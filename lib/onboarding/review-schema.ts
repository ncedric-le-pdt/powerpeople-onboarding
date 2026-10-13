import { z } from "zod";
import { PRIVACY_NOTICE_VERSION } from "@/lib/config/onboarding-legal";

// Deliberately takes hasQualifyingDocument as a factory parameter rather
// than a schema field — it's a server-derived fact about the applicant's
// documents, never something the form itself collects or the browser can
// set, so it can't live inside the object being validated.
export function createReviewSchema(hasQualifyingDocument: boolean) {
  return z
    .object({
      informationCorrect: z
        .boolean()
        .refine((value) => value === true, {
          message: "Bitte bestätigen Sie, dass Ihre Angaben vollständig und richtig sind.",
        }),
      privacyNoticeAcknowledged: z
        .boolean()
        .refine((value) => value === true, {
          message: "Bitte bestätigen Sie, dass Sie die Datenschutzerklärung gelesen haben.",
        }),
      documentAuthenticityConfirmed: z.boolean(),
    })
    // documentAuthenticityConfirmed is only required to be true when a
    // qualifying document already exists — otherwise false is valid (and
    // toSubmitReviewPayload force-converts any true back to false in that
    // case, so the browser can't grant itself a confirmation that doesn't
    // apply).
    .superRefine((values, ctx) => {
      if (hasQualifyingDocument && values.documentAuthenticityConfirmed !== true) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Bitte bestätigen Sie die Echtheit Ihrer hochgeladenen Dokumente.",
          path: ["documentAuthenticityConfirmed"],
        });
      }
    });
}

export type ReviewFormValues = {
  informationCorrect: boolean;
  privacyNoticeAcknowledged: boolean;
  documentAuthenticityConfirmed: boolean;
};

export type SubmitReviewPayload = {
  informationCorrect: boolean;
  privacyNoticeAcknowledged: boolean;
  documentAuthenticityConfirmed: boolean;
  privacyNoticeVersion: string;
};

// Converts already-validated form values to the RPC payload. Relies
// entirely on hasQualifyingDocument as loaded server-side (never the
// browser) to force documentAuthenticityConfirmed back to false when no
// qualifying document exists — even if a stale/tampered form value of
// true somehow reached here. privacyNoticeVersion always comes from the
// server config constant, never from the form/browser.
export function toSubmitReviewPayload(
  values: ReviewFormValues,
  hasQualifyingDocument: boolean,
): SubmitReviewPayload {
  return {
    informationCorrect: values.informationCorrect,
    privacyNoticeAcknowledged: values.privacyNoticeAcknowledged,
    documentAuthenticityConfirmed: hasQualifyingDocument
      ? values.documentAuthenticityConfirmed
      : false,
    privacyNoticeVersion: PRIVACY_NOTICE_VERSION,
  };
}

// EIN-01C: shown when the form the applicant is looking at is not the one this server
// records. Nothing was submitted; reloading shows (and re-asks for) the current wording.
// Lives here (client-safe) so the Review form and its tests can use it; review-service.ts
// re-exports it for the server side.
export const FORM_OUTDATED_MESSAGE =
  "Das Formular wurde aktualisiert. Bitte laden Sie die Seite neu und bestätigen Sie Ihre Angaben erneut.";

// EIN-01C: shown when the bank information (account holder, IBAN, bank facts) changed after the
// Review page was rendered. Nothing was submitted; the reloaded page shows the current
// information, which the applicant then confirms.
export const REVIEW_OUTDATED_MESSAGE =
  "Ihre Bankangaben haben sich seit dem Laden dieser Seite geändert. Bitte prüfen Sie die Angaben erneut und senden Sie sie dann ab.";
