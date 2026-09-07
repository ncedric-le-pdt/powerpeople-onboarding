import type { Metadata } from "next";
import { getVerifiedApplicantSession } from "@/lib/applicants/session-verification";
import { OnboardingShell } from "@/components/onboarding/onboarding-shell";
import { ReviewForm, type ReviewFormDraft } from "@/components/onboarding/review-form";
import { BelehrungSection } from "@/components/onboarding/belehrung-section";
import { getStepById } from "@/lib/onboarding/steps";
import { loadReviewDraft } from "@/lib/applicants/review-service";
import { loadBelehrungStatus, type BelehrungDisplayState } from "@/lib/applicants/belehrung-service";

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

  const [draft, sicherheitsbelehrungResult, folgebelehrungResult] = await Promise.all([
    loadReviewDraft(result.applicantId, resumeTokenId),
    loadBelehrungStatus(result.applicantId, "sicherheitsbelehrung"),
    loadBelehrungStatus(result.applicantId, "folgebelehrung"),
  ]);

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
      })),
    },
  };

  // A failed initial status check degrades to "not generated" for
  // display only — the applicant can still press "Erstellen", which
  // surfaces a real error via generateOrGetBelehrungAction if something
  // is genuinely broken. This section's own load failure must never
  // block the rest of Review from rendering.
  const initialBelehrungStates: BelehrungDisplayState[] = [
    sicherheitsbelehrungResult.success
      ? sicherheitsbelehrungResult.state
      : { belehrungType: "sicherheitsbelehrung", status: "not_generated", generatedAt: null },
    folgebelehrungResult.success
      ? folgebelehrungResult.state
      : { belehrungType: "folgebelehrung", status: "not_generated", generatedAt: null },
  ];

  return (
    <OnboardingShell currentStep={activeStep} furthestReachedStepNumber={result.currentStep}>
      <div className="flex flex-col gap-6">
        <BelehrungSection resumeTokenId={resumeTokenId} initialStates={initialBelehrungStates} />
        <ReviewForm resumeTokenId={resumeTokenId} draft={clientDraft} />
      </div>
    </OnboardingShell>
  );
}
