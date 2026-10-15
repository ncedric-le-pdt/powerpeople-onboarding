"use server";

import { cookies, headers } from "next/headers";
import { after } from "next/server";
import { z } from "zod";
import {
  createReviewSchema,
  toSubmitReviewPayload,
  type ReviewFormValues,
} from "@/lib/onboarding/review-schema";
import { verifyApplicantSession } from "@/lib/applicants/session-verification";
import {
  FORM_OUTDATED_MESSAGE,
  loadReviewDraft,
  submitApplicantOnboarding,
  type SubmitRefusalCode,
} from "@/lib/applicants/review-service";
import { CURRENT_FORM_CATALOG, ONBOARDING_FORM_VERSION } from "@/lib/onboarding/form-catalog";
import { catalogSha256 } from "@/lib/onboarding/form-catalog-hash";
import { generateSubmissionReceipt } from "@/lib/receipt/receipt-service";
import { extractNetworkEvidence, isNetworkEvidenceCollectionEnabled } from "@/lib/applicants/network-evidence";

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

// The catalog the Review page was rendered from (computed on the server when the page was
// built). Structure only here; whether it is still the catalog this server serves is decided
// below, after the session is verified.
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const formEvidenceSchema = z.object({
  formVersion: z.string().min(1).max(64),
  catalogSha256: sha256Schema,
  // Fingerprints of the bank information the page showed. Only echoed to the database, which
  // compares them with the stored state; a wrong value can only make the submission fail.
  reviewedAccountSha256: sha256Schema,
  reviewedBankSha256: sha256Schema,
});

export async function submitReviewAction(
  resumeTokenId: string,
  input: ReviewFormValues,
  renderedForm: {
    formVersion: string;
    catalogSha256: string;
    reviewedAccountSha256: string;
    reviewedBankSha256: string;
  },
): Promise<SubmitReviewActionResult> {
  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const parsedRenderedForm = formEvidenceSchema.safeParse(renderedForm);
  if (!parsedRenderedForm.success) {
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

  // The applicant confirmed the declarations of the catalog version their page showed. If this
  // server no longer serves exactly that catalog (a deployment in between), nothing is submitted
  // and the applicant reloads: the evidence can never record a version other than the one shown.
  const currentCatalogSha256 = catalogSha256(CURRENT_FORM_CATALOG);
  if (
    parsedRenderedForm.data.formVersion !== ONBOARDING_FORM_VERSION ||
    parsedRenderedForm.data.catalogSha256 !== currentCatalogSha256
  ) {
    return { success: false, error: FORM_OUTDATED_MESSAGE, code: "form_outdated" };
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

  // Network evidence (EIN-03) is read from the request headers on the server, only when collection
  // is switched on (off by default). Never from the form values above.
  const network = isNetworkEvidenceCollectionEnabled() ? extractNetworkEvidence(await headers()) : undefined;

  const result = await submitApplicantOnboarding(session.applicantId, payload, {
    formVersion: ONBOARDING_FORM_VERSION,
    catalogSha256: currentCatalogSha256,
    // The URL id of the session whose cookie was just verified - the database checks that it is
    // still the applicant's current session.
    sessionResumeTokenId: parsedResumeTokenId.data,
    reviewedBank: {
      accountSha256: parsedRenderedForm.data.reviewedAccountSha256,
      bankSha256: parsedRenderedForm.data.reviewedBankSha256,
    },
    ...(network ? { network } : {}),
  });

  if (!result.success) {
    // T6 / BANK-01: the database is the only authority for the employment and
    // bank-details gates; the action just passes the stable recovery code
    // through (no raw SQL error).
    return result.code
      ? { success: false, error: result.error, code: result.code }
      : { success: false, error: result.error };
  }

  // EIN-02: the immutable snapshot now exists. Start generating the Einreichungsnachweis after the
  // response, so the applicant never waits for it and its outcome can never change theirs: the
  // submission is already committed, generation never throws, and anything that goes wrong here
  // (failure, a restart before it runs, `after` unavailable) is picked up by the durable recovery
  // sweep and the Office retry. Nothing about the PDF is returned to the applicant.
  try {
    const applicantId = session.applicantId;
    after(async () => {
      await generateSubmissionReceipt(applicantId);
    });
  } catch {
    console.error("receipt_generation_not_scheduled");
  }

  return {
    success: true,
    status: "submitted",
    submittedAt: result.submittedAt,
  };
}
