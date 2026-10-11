"use server";

import { cookies } from "next/headers";
import { z } from "zod";
import {
  createReviewSchema,
  toSubmitReviewPayload,
  type ReviewFormValues,
} from "@/lib/onboarding/review-schema";
import { verifyApplicantSession } from "@/lib/applicants/session-verification";
import {
  loadReviewDraft,
  submitApplicantOnboarding,
  type SubmitRefusalCode,
} from "@/lib/applicants/review-service";

const RESUME_TOKEN_COOKIE_NAME = "pp_onboarding_v1";
const resumeTokenIdSchema = z.uuid();

// Deliberately a different literal than the GENERIC_ERROR_MESSAGE used by
// every other onboarding action/service in this project — this exact
// string is specified by this ticket. See the ticket report for the
// resulting wording inconsistency across the codebase.
const GENERIC_ERROR_MESSAGE =
  "Die Angaben konnten nicht gespeichert werden. Bitte versuchen Sie es erneut.";

// Structural-only shape check, before hasQualifyingDocument is known (it
// can only be derived after loading the applicant's own ReviewDraft
// below). The business-rule validation (which fields must be true, and
// only conditionally for documentAuthenticityConfirmed) is applied
// afterward via createReviewSchema(hasQualifyingDocument).
const baseReviewInputSchema = z.object({
  informationCorrect: z.boolean(),
  privacyNoticeAcknowledged: z.boolean(),
  documentAuthenticityConfirmed: z.boolean(),
});

export type SubmitReviewActionResult =
  | { success: true; status: "submitted"; submittedAt: string | null }
  | { success: false; error: string; code?: SubmitRefusalCode };

export async function submitReviewAction(
  resumeTokenId: string,
  input: ReviewFormValues,
): Promise<SubmitReviewActionResult> {
  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const parsedBaseInput = baseReviewInputSchema.safeParse(input);
  if (!parsedBaseInput.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  // Never trust an applicantId supplied by the browser (and none is
  // accepted here — there's no such parameter). Identity is re-derived
  // from resumeTokenId + the HttpOnly cookie + a fresh session
  // verification, exactly like every other onboarding save action does.
  const cookieStore = await cookies();
  const rawToken = cookieStore.get(RESUME_TOKEN_COOKIE_NAME)?.value;

  if (!rawToken) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const session = await verifyApplicantSession(
    parsedResumeTokenId.data,
    rawToken,
  );

  if (!session.valid) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const reviewDraft = await loadReviewDraft(
    session.applicantId,
    parsedResumeTokenId.data,
  );

  if (!reviewDraft) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  // hasQualifyingDocument comes only from the server-loaded draft — the
  // browser has no way to influence which schema/rule is applied here.
  const reviewSchema = createReviewSchema(reviewDraft.hasQualifyingDocument);
  const parsedInput = reviewSchema.safeParse(parsedBaseInput.data);
  if (!parsedInput.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const payload = toSubmitReviewPayload(
    parsedInput.data,
    reviewDraft.hasQualifyingDocument,
  );

  const result = await submitApplicantOnboarding(session.applicantId, payload);

  if (!result.success) {
    // T6 / BANK-01: the database is the only authority for the employment and
    // bank-details gates; the action just passes the stable recovery code
    // through (no raw SQL error).
    return result.code
      ? { success: false, error: result.error, code: result.code }
      : { success: false, error: result.error };
  }

  return {
    success: true,
    status: "submitted",
    submittedAt: result.submittedAt,
  };
}
