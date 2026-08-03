import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  generateResumeToken,
  generateResumeTokenId,
  hashResumeToken,
} from "@/lib/applicants/tokens";
import type { StartFormValues } from "@/lib/validation/start-form";

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

export type CreateApplicantSessionResult =
  | {
      success: true;
      applicantId: string;
      resumeTokenId: string;
      resumeToken: string;
    }
  | { success: false; error: string };

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Creates a new applicant onboarding session by calling the
 * `create_applicant_session` database function, which inserts the
 * `applicants` and `applicant_profiles` rows atomically (both succeed or
 * both roll back — see the migration for the function definition).
 *
 * The raw secret resume token exists only in this function's return value
 * (consumed by the caller to set an HttpOnly cookie) — it is hashed before
 * being sent to the database and is never logged.
 */
export async function createApplicantSession(
  input: StartFormValues,
): Promise<CreateApplicantSessionResult> {
  const supabase = createAdminClient();

  const resumeToken = generateResumeToken();
  const resumeTokenId = generateResumeTokenId();
  const resumeTokenHash = hashResumeToken(resumeToken);

  const { data: applicantId, error } = await supabase.rpc(
    "create_applicant_session",
    {
      p_email: normalizeEmail(input.email),
      p_phone: input.phone,
      p_resume_token_hash: resumeTokenHash,
      p_resume_token_id: resumeTokenId,
    },
  );

  if (error || typeof applicantId !== "string") {
    // Log only the error code — never the full error object, which can
    // embed constraint-violation details (e.g. the applicant's email) in
    // its `message`/`details` fields.
    console.error("Failed to create applicant session, code:", error?.code);
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return {
    success: true,
    applicantId,
    resumeTokenId,
    resumeToken,
  };
}
