import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { createAdminClient } from "@/lib/supabase/admin";
import { hashResumeToken } from "@/lib/applicants/tokens";

const RESUME_TOKEN_COOKIE_NAME = "pp_onboarding_v1";

export type VerifyApplicantSessionResult =
  | {
      valid: true;
      applicantId: string;
      status: string;
      currentStep: number;
      firstName: string | null;
    }
  | {
      valid: false;
    };

/**
 * Verifies that the given raw resume token (from the `pp_onboarding_v1`
 * cookie) actually belongs to the applicant identified by `resumeTokenId`
 * (from the URL). Both must match the same row — the public id alone is
 * never sufficient.
 *
 * Returns only the minimum needed to render the onboarding placeholder
 * (now including firstName, for the welcome step's personalization —
 * added to this same already-verified, already-scoped query rather than
 * a second lookup, so a cross-applicant leak here is exactly as
 * impossible as it already was for status/currentStep). Never returns
 * email, phone, the raw token, or the stored hash, and never logs any
 * of those either.
 */
export async function verifyApplicantSession(
  resumeTokenId: string,
  rawToken: string,
): Promise<VerifyApplicantSessionResult> {
  const resumeTokenHash = hashResumeToken(rawToken);
  const supabase = createAdminClient();

  const { data, error } = await supabase
    .from("applicants")
    .select("id, status, current_step, applicant_profiles(first_name)")
    .eq("resume_token_id", resumeTokenId)
    .eq("resume_token_hash", resumeTokenHash)
    .maybeSingle();

  if (error) {
    // .maybeSingle() already treats "no rows" as a non-error null result,
    // so reaching here means a genuine query failure. Log only the error
    // code — never the full error object.
    console.error("Failed to verify applicant session, code:", error.code);
    return { valid: false };
  }

  if (!data) {
    return { valid: false };
  }

  // applicant_profiles is a strict one-to-one with applicants
  // (applicant_id is its own primary key, per the schema migration), but
  // PostgREST's embed can still surface it as an array depending on how
  // the relationship is inferred — handled defensively either way,
  // never assumed.
  const profile = Array.isArray(data.applicant_profiles) ? data.applicant_profiles[0] : data.applicant_profiles;

  return {
    valid: true,
    applicantId: data.id,
    status: data.status,
    currentStep: data.current_step,
    firstName: profile?.first_name ?? null,
  };
}

/**
 * Request-scoped session loader for use across a layout and the page(s)
 * it wraps. Reads the HttpOnly cookie internally (callers never see the
 * raw token) and calls `verifyApplicantSession()` unchanged.
 *
 * Wrapped in React's `cache()` so that within a single request, calling
 * this from both `app/onboarding/[resumeTokenId]/layout.tsx` and the
 * active page underneath it results in exactly one Supabase query, not
 * two — `cache()` dedupes by argument identity for the lifetime of one
 * render pass. See Ticket 5.2 for the reasoning behind still having each
 * page re-check the result rather than trusting the layout alone.
 */
export const getVerifiedApplicantSession = cache(
  async (resumeTokenId: string): Promise<VerifyApplicantSessionResult> => {
    const cookieStore = await cookies();
    const rawToken = cookieStore.get(RESUME_TOKEN_COOKIE_NAME)?.value;

    if (!rawToken) {
      return { valid: false };
    }

    return verifyApplicantSession(resumeTokenId, rawToken);
  },
);
