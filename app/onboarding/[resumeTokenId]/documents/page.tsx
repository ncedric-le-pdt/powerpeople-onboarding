import type { Metadata } from "next";
import { getVerifiedApplicantSession } from "@/lib/applicants/session-verification";
import { OnboardingShell } from "@/components/onboarding/onboarding-shell";
import { DocumentsForm } from "@/components/onboarding/documents-form";
import { getStepById } from "@/lib/onboarding/steps";
import { loadApplicantDocumentsDraft } from "@/lib/applicants/document-service";

export const metadata: Metadata = {
  title: "Dokumente | PowerPeople",
};

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

export default async function DocumentsPage({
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

  const activeStep = getStepById("documents");
  if (!activeStep) {
    throw new Error("Missing 'documents' step configuration");
  }

  const draft = await loadApplicantDocumentsDraft(result.applicantId);

  if (!draft) {
    return (
      <OnboardingShell
        currentStep={activeStep}
        furthestReachedStepNumber={result.currentStep}
      >
        <p role="alert" className="text-sm text-red-600">
          {GENERIC_ERROR_MESSAGE}
        </p>
      </OnboardingShell>
    );
  }

  // storagePath is never sent to the client — the only path the browser
  // ever learns comes from a fresh, single-use signed-upload response
  // returned by a Server Action, never from the initial page load.
  const clientDocuments = draft.documents.map((document) => ({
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
  }));

  return (
    <OnboardingShell
      currentStep={activeStep}
      furthestReachedStepNumber={result.currentStep}
    >
      <DocumentsForm
        resumeTokenId={resumeTokenId}
        applicantStatus={result.status}
        initialRequirements={draft.requirements}
        initialDocuments={clientDocuments}
        initialCompletion={draft.completion}
      />
    </OnboardingShell>
  );
}
