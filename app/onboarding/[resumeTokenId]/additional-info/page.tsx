import type { Metadata } from "next";
import { getVerifiedApplicantSession } from "@/lib/applicants/session-verification";
import { OnboardingShell } from "@/components/onboarding/onboarding-shell";
import { AdditionalInfoForm } from "@/components/onboarding/additional-info-form";
import { getStepById } from "@/lib/onboarding/steps";
import { loadAdditionalInfoDraft } from "@/lib/applicants/profile-service";
import {
  loadApplicantDocumentsDraft,
  type DocumentRequirementRecord,
} from "@/lib/applicants/document-service";
import { DOCUMENT_TYPE } from "@/lib/onboarding/document-requirements";
import type { AdditionalInfoFormValues } from "@/lib/onboarding/additional-info-schema";
import type { ClientDocumentRecord } from "@/components/onboarding/documents-form";

export const metadata: Metadata = {
  title: "Weitere Angaben | PowerPeople",
};

// Same active/historical distinction DocumentsForm/EmploymentPage
// already apply — superseded versions stay in the database for audit
// history but are never shown as "the current file" to the applicant.
const ACTIVE_DOCUMENT_STATUSES = new Set([
  "pending_upload",
  "uploaded",
  "verified",
  "rejected",
]);

// Same three read-only statuses DocumentsForm/EmploymentPage already
// treat as final — mutation RPCs reject anything but 'in_progress'
// (assert_applicant_in_progress), so this is purely a UI reflection of
// an existing backend rule, not a new access rule.
const READ_ONLY_STATUSES = new Set(["submitted", "completed", "archived"]);

export default async function AdditionalInfoPage({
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

  const activeStep = getStepById("additional-info");
  if (!activeStep) {
    throw new Error("Missing 'additional-info' step configuration");
  }

  const draft = await loadAdditionalInfoDraft(result.applicantId);

  const initialValues: AdditionalInfoFormValues = {
    insuranceType: draft?.insuranceType ?? "",
    insuranceStatus: draft?.insuranceStatus ?? "",
    providerName: draft?.providerName ?? "",
    residencePermitValidUntil: draft?.residencePermitValidUntil ?? "",
    workPermitValidUntil: draft?.workPermitValidUntil ?? "",
  };

  // Residence/work permit uploads (UX refinement ticket) — same
  // architecture as EmploymentPage's own certificate upload (Ticket
  // 5.11.4): reuse DocumentUploadRow unmodified, loading exactly the
  // requirement + active-document rows it needs. Only relevant for a
  // confirmed non-EU applicant — seed_applicant_document_requirements
  // never seeds either row otherwise, so both stay null for an EU
  // applicant without an extra guard here.
  let residencePermitRequirement: DocumentRequirementRecord | null = null;
  let residencePermitDocuments: ClientDocumentRecord[] = [];
  let workPermitRequirement: DocumentRequirementRecord | null = null;
  let workPermitDocuments: ClientDocumentRecord[] = [];
  let permitDocumentsLoadFailed = false;

  if (draft?.isEuCitizen === false) {
    const documentsDraft = await loadApplicantDocumentsDraft(result.applicantId);

    if (!documentsDraft) {
      permitDocumentsLoadFailed = true;
    } else {
      const toClientRecords = (requirement: DocumentRequirementRecord | null): ClientDocumentRecord[] =>
        requirement
          ? documentsDraft.documents
              .filter(
                (document) =>
                  document.requirementId === requirement.id &&
                  ACTIVE_DOCUMENT_STATUSES.has(document.status),
              )
              // storagePath is never sent to the client — same rule
              // documents/page.tsx applies for the same reason.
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

      residencePermitRequirement =
        documentsDraft.requirements.find(
          (requirement) => requirement.documentType === DOCUMENT_TYPE.RESIDENCE_PERMIT,
        ) ?? null;
      workPermitRequirement =
        documentsDraft.requirements.find(
          (requirement) => requirement.documentType === DOCUMENT_TYPE.WORK_PERMIT,
        ) ?? null;

      residencePermitDocuments = toClientRecords(residencePermitRequirement);
      workPermitDocuments = toClientRecords(workPermitRequirement);
    }
  }

  return (
    <OnboardingShell
      currentStep={activeStep}
      furthestReachedStepNumber={result.currentStep}
    >
      <AdditionalInfoForm
        resumeTokenId={resumeTokenId}
        initialValues={initialValues}
        isEuCitizen={draft?.isEuCitizen ?? null}
        residencePermitRequirement={residencePermitRequirement}
        residencePermitDocuments={residencePermitDocuments}
        workPermitRequirement={workPermitRequirement}
        workPermitDocuments={workPermitDocuments}
        permitDocumentsLoadFailed={permitDocumentsLoadFailed}
        permitDocumentsReadOnly={READ_ONLY_STATUSES.has(result.status)}
      />
    </OnboardingShell>
  );
}
