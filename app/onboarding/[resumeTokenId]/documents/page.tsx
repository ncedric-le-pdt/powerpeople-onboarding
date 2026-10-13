import type { Metadata } from "next";
import { getVerifiedApplicantSession } from "@/lib/applicants/session-verification";
import { OnboardingShell } from "@/components/onboarding/onboarding-shell";
import { DocumentsForm } from "@/components/onboarding/documents-form";
import { getStepById } from "@/lib/onboarding/steps";
import { loadApplicantDocumentsDraft, loadNachreichungState } from "@/lib/applicants/document-service";
import {
  INLINE_MANAGED_DOCUMENT_TYPES,
  isActiveDocumentType,
} from "@/lib/onboarding/document-requirements";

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

  // school_certificate/university_enrollment_certificate moved to the
  // Employment step (Ticket 5.11.4); residence_permit/work_permit moved
  // to the Additional Info step (UX refinement ticket) — their
  // requirement rows and any uploaded documents are never deleted, only
  // excluded from what this page displays. Filtering happens here, at
  // the page → client-component boundary, so document-service.ts's
  // loader stays the single generic source of truth for "currently
  // applicable" that this page and both other steps rely on.
  //
  // isActiveDocumentType (Ticket 5.11.8) is defense-in-depth, not the
  // primary mechanism — seed_applicant_document_requirements no longer
  // seeds or returns the five obsolete types at all, so
  // loadApplicantDocumentsDraft's "currently applicable" set already
  // excludes them structurally. This filter guards against a historical
  // obsolete row ever surfacing here regardless, and documents the
  // exclusion explicitly at the presentation layer too.
  //
  // openForPostSubmissionReupload (Mannheim pilot ticket) overrides the
  // inline-managed exclusion specifically: once Office sends
  // "Nachreichung anfordern" for a submitted applicant, Documents
  // becomes the one restricted-reupload surface for whichever type(s)
  // were actually requested, regardless of which step normally manages
  // that type while in_progress — an applicant with an open request for
  // e.g. residence_permit sees it here, not on the (still fully
  // read-only) Additional Info step. For an in_progress applicant this
  // flag is always false (see document-service.ts's own comment), so
  // this changes nothing about the normal in-progress flow.
  const openRequirementIds = new Set(
    draft.requirements.filter((requirement) => requirement.openForPostSubmissionReupload).map((r) => r.id),
  );

  const visibleRequirements = draft.requirements.filter(
    (requirement) =>
      (!INLINE_MANAGED_DOCUMENT_TYPES.has(requirement.documentType) || requirement.openForPostSubmissionReupload) &&
      isActiveDocumentType(requirement.documentType),
  );

  // storagePath is never sent to the client — the only path the browser
  // ever learns comes from a fresh, single-use signed-upload response
  // returned by a Server Action, never from the initial page load.
  const clientDocuments = draft.documents
    .filter(
      (document) =>
        (!INLINE_MANAGED_DOCUMENT_TYPES.has(document.documentType) ||
          (document.requirementId !== null && openRequirementIds.has(document.requirementId))) &&
        isActiveDocumentType(document.documentType),
    )
    .map((document) => ({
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
    }));

  // Only a submitted applicant with an open request has a Nachreichung
  // visit that can be finished; everyone else never needs this lookup.
  const nachreichung =
    result.status === "submitted" && openRequirementIds.size > 0
      ? await loadNachreichungState(result.applicantId)
      : null;

  return (
    <OnboardingShell
      currentStep={activeStep}
      furthestReachedStepNumber={result.currentStep}
    >
      <DocumentsForm
        nachreichung={nachreichung}
        resumeTokenId={resumeTokenId}
        applicantStatus={result.status}
        initialRequirements={visibleRequirements}
        initialDocuments={clientDocuments}
        initialCompletion={draft.completion}
      />
    </OnboardingShell>
  );
}
