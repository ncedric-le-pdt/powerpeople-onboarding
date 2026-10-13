import type { Metadata } from "next";
import { getVerifiedApplicantSession } from "@/lib/applicants/session-verification";
import { OnboardingShell } from "@/components/onboarding/onboarding-shell";
import { ReviewForm, type ReviewFormDraft } from "@/components/onboarding/review-form";
import { getStepById } from "@/lib/onboarding/steps";
import { loadReviewDraft } from "@/lib/applicants/review-service";
import { CURRENT_FORM_CATALOG, ONBOARDING_FORM_VERSION } from "@/lib/onboarding/form-catalog";
import { catalogSha256 } from "@/lib/onboarding/form-catalog-hash";

export const metadata: Metadata = {
  title: "Prüfen und absenden | PowerPeople",
};

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

export default async function ReviewPage({
  params,
}: {
  params: Promise<{ resumeTokenId: string }>;
}) {
  const { resumeTokenId } = await params;

  // layout.tsx is the single place that decides access; this call is
  // deduped by React's cache() (see session-verification.ts) and exists
  // only so TypeScript can narrow `result` to the valid-session shape.
  // If verification fails, layout.tsx has already rendered DeniedAccess
  // instead of this page, so this branch is unreachable in practice.
  const result = await getVerifiedApplicantSession(resumeTokenId);
  if (!result.valid) {
    return null;
  }

  const activeStep = getStepById("review");
  if (!activeStep) {
    throw new Error("Missing 'review' step configuration");
  }

  const draft = await loadReviewDraft(result.applicantId, resumeTokenId);

  if (!draft) {
    return (
      <OnboardingShell currentStep={activeStep} furthestReachedStepNumber={result.currentStep}>
        <p role="alert" className="text-sm text-red-600">
          {GENERIC_ERROR_MESSAGE}
        </p>
      </OnboardingShell>
    );
  }

  // documents.documents[].storagePath embeds the applicant's raw UUID
  // ('applicants/' || applicant_id || ...') and must never reach the
  // browser — stripped here exactly like documents/page.tsx already
  // does for its own client document list, rather than in
  // review-service.ts (loadReviewDraft's return shape is left
  // untouched; this is purely a page → client-component boundary
  // concern).
  const clientDraft: ReviewFormDraft = {
    ...draft,
    documents: {
      requirements: draft.documents.requirements,
      completion: draft.documents.completion,
      documents: draft.documents.documents.map((document) => ({
        id: document.id,
        requirementId: document.requirementId,
        documentType: document.documentType,
        originalFilename: document.originalFilename,
        mimeType: document.mimeType,
        fileSize: document.fileSize,
        status: document.status,
        uploadedAt: document.uploadedAt,
        verifiedAt: document.verifiedAt,
        rejectedAt: document.rejectedAt,
        rejectionReason: document.rejectionReason,
        side: document.side ?? null,
      })),
    },
  };

  return (
    <OnboardingShell currentStep={activeStep} furthestReachedStepNumber={result.currentStep}>
      <ReviewForm
        resumeTokenId={resumeTokenId}
        draft={clientDraft}
        formCatalog={{ version: ONBOARDING_FORM_VERSION, sha256: catalogSha256(CURRENT_FORM_CATALOG) }}
      />
    </OnboardingShell>
  );
}
