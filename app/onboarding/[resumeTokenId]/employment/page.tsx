import type { Metadata } from "next";
import { getVerifiedApplicantSession } from "@/lib/applicants/session-verification";
import { OnboardingShell } from "@/components/onboarding/onboarding-shell";
import { EmploymentForm } from "@/components/onboarding/employment-form";
import { getStepById } from "@/lib/onboarding/steps";
import { loadEmploymentDraft } from "@/lib/applicants/profile-service";
import {
  loadApplicantDocumentsDraft,
  type DocumentRequirementRecord,
} from "@/lib/applicants/document-service";
import { certificateDocumentTypeForStatus } from "@/lib/onboarding/document-requirements";
import {
  isPriorAgencyOutsideWindow,
  isSecondaryReconfirmationNeeded,
  isShortTermAnswerStale,
  toEmploymentFormValues,
} from "@/lib/onboarding/employment-answers";
import { berlinToday, berlinYear } from "@/lib/utils/berlin-date";
import type { ClientDocumentRecord } from "@/components/onboarding/documents-form";

export const metadata: Metadata = {
  title: "Beschäftigungsangaben | PowerPeople",
};

// Same active/historical distinction DocumentsForm's own
// activeDocumentsFor already applies (Ticket 5.8.6 §13) — superseded
// versions stay in the database for audit history but are never shown
// as "the current file" to the applicant.
const ACTIVE_DOCUMENT_STATUSES = new Set([
  "pending_upload",
  "uploaded",
  "verified",
  "rejected",
]);

// Same three read-only statuses DocumentsForm/ReviewForm already treat
// as final — mutation RPCs reject anything but 'in_progress'
// (assert_applicant_in_progress), so this is purely a UI reflection of
// an existing backend rule, not a new access rule.
const READ_ONLY_STATUSES = new Set(["submitted", "completed", "archived"]);

export default async function EmploymentPage({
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

  const activeStep = getStepById("employment");
  if (!activeStep) {
    throw new Error("Missing 'employment' step configuration");
  }

  const draft = await loadEmploymentDraft(result.applicantId);

  // T2: the Europe/Berlin calendar facts for this render — the year the
  // Kurzfristige-Beschäftigung question is asked for, and the "today"
  // the date rules validate against. Computed here on the server, never
  // in the browser; the Server Action recomputes them freshly on save.
  const now = new Date();
  const dateContext = { today: berlinToday(now), year: berlinYear(now) };

  // A short-term answer saved for another calendar year is not prefilled
  // (toEmploymentFormValues blanks it) — the applicant answers it again
  // for dateContext.year, with a notice explaining why.
  const initialValues = toEmploymentFormValues(draft, dateContext.year);
  const shortTermAnswerStale = draft ? isShortTermAnswerStale(draft, dateContext.year) : false;
  const secondaryReconfirmationNeeded = draft ? isSecondaryReconfirmationNeeded(draft) : false;
  const priorAgencyOutsideWindow = draft
    ? isPriorAgencyOutsideWindow(draft, dateContext.today)
    : false;

  // The certificate upload is optional and secondary to the Employment
  // profile itself — a failure loading it must never block the
  // Employment form (which already loaded successfully above via
  // `draft`). `certificateLoadFailed` lets EmploymentForm show a
  // generic "currently unavailable" note in place of the upload
  // control instead of failing the whole page, matching the same
  // fail-soft posture Ticket 5.9.4's Review page already established
  // for its own optional sections.
  const relevantCertificateType = certificateDocumentTypeForStatus(
    draft?.currentStatus ?? null,
  );

  let certificateRequirement: DocumentRequirementRecord | null = null;
  let certificateDocuments: ClientDocumentRecord[] = [];
  let certificateLoadFailed = false;

  if (relevantCertificateType) {
    const documentsDraft = await loadApplicantDocumentsDraft(result.applicantId);

    if (!documentsDraft) {
      certificateLoadFailed = true;
    } else {
      certificateRequirement =
        documentsDraft.requirements.find(
          (requirement) => requirement.documentType === relevantCertificateType,
        ) ?? null;

      // storagePath is never sent to the client — same rule
      // documents/page.tsx already applies for the exact same reason:
      // the only path/token the browser ever learns comes from a
      // fresh, single-use signed-upload response returned by a Server
      // Action, never from the initial page load.
      certificateDocuments = certificateRequirement
        ? documentsDraft.documents
            .filter(
              (document) =>
                document.requirementId === certificateRequirement!.id &&
                ACTIVE_DOCUMENT_STATUSES.has(document.status),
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
            }))
        : [];
    }
  }

  return (
    <OnboardingShell
      currentStep={activeStep}
      furthestReachedStepNumber={result.currentStep}
    >
      <EmploymentForm
        resumeTokenId={resumeTokenId}
        initialValues={initialValues}
        dateContext={dateContext}
        shortTermAnswerStale={shortTermAnswerStale}
        secondaryReconfirmationNeeded={secondaryReconfirmationNeeded}
        priorAgencyOutsideWindow={priorAgencyOutsideWindow}
        certificateRequirement={certificateRequirement}
        certificateDocuments={certificateDocuments}
        certificateLoadFailed={certificateLoadFailed}
        certificateReadOnly={READ_ONLY_STATUSES.has(result.status)}
      />
    </OnboardingShell>
  );
}
