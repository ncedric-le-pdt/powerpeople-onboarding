import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { LohnApplicantHeader } from "@/components/lohn/lohn-applicant-header";
import { LohnApplicantProfileSection } from "@/components/lohn/lohn-applicant-profile";
import { ArchiveApplicantButton } from "@/components/office/archive-applicant-button";
import { formatApplicantName } from "@/lib/office/applicant-labels";
import { LohnCompleteButton } from "@/components/lohn/lohn-complete-button";
import { LohnCrossCheck } from "@/components/lohn/lohn-cross-check";
import { LohnDocumentsSection } from "@/components/lohn/lohn-documents-section";
import { Card } from "@/components/ui/card";
import { getLohnApplicantProfile } from "@/lib/lohn/applicant-profile-service";
import { getLohnApplicantBank, toCrossCheckBank } from "@/lib/lohn/applicant-bank-service";
import { buildCrossCheck } from "@/lib/lohn/cross-check";
import {
  getLohnApplicantReview,
  getLohnReviewDocuments,
  getLohnReviewProgress,
  isValidLohnUuid,
} from "@/lib/lohn/review-service";
import { resolveLohnUser } from "@/lib/lohn/session";
import { CompletionDocumentCard } from "@/components/belehrungen/completion-document-card";
import { getLohnCompletionDocument } from "@/lib/belehrungen/completion/service";
import { getLohnSubmissionReceipt } from "@/lib/lohn/submission-receipt-service";
import { fetchPpExportFields } from "@/lib/zvoove/outbound/pp-fields";
import { EditableSection, SectionEditAction } from "@/components/staff-edit/editable-section";
import { ChangeHistoryDialog } from "@/components/staff-edit/change-history-dialog";
import { StaffEditStateNotice } from "@/components/staff-edit/edit-state-notice";
import type { StaffEditRenderer } from "@/components/staff-edit/renderer";
import { getStaffEditState } from "@/lib/staff-edit/service";
import type { StaffEditActions } from "@/lib/staff-edit/action-types";
import { archiveApplicantAction } from "@/app/lohn/(dashboard)/archive/actions";
import { getStaffChangeHistoryAction, loadStaffSectionAction, saveStaffSectionAction } from "./actions";

export const metadata: Metadata = {
  title: "Bewerber:in | PowerPeople Lohn",
};

type LohnApplicantPageProps = {
  params: Promise<{ applicantId: string }>;
};

// Server Component only. An invalid UUID never reaches the database. The
// review RPC is the authorization boundary: it resolves the caller's
// branch from lohn_users and answers "not found" identically for a
// missing applicant, another branch's applicant and an applicant that is
// not (or no longer) a Lohn work item. The export fields are only read
// after that check succeeded. The PowerPeople profile RPC authorizes
// itself the same way; if the applicant left the work list in between
// it is "not found" too (never a partial page), and any other failure
// throws to app/lohn/error.tsx rather than hiding payroll data.
export default async function LohnApplicantPage({ params }: LohnApplicantPageProps) {
  const { applicantId } = await params;

  if (!isValidLohnUuid(applicantId)) {
    notFound();
  }

  const user = await resolveLohnUser();
  if (!user.valid) {
    return null;
  }

  const result = await getLohnApplicantReview(user.userId, applicantId);
  if (result.status === "not_found") {
    notFound();
  }
  const { review } = result;

  const [documents, ppFields, profileResult, progressResult, bankResult, receipt, completion] = await Promise.all([
    getLohnReviewDocuments(user.userId, applicantId),
    fetchPpExportFields(applicantId),
    getLohnApplicantProfile(user.userId, applicantId),
    getLohnReviewProgress(user.userId, applicantId),
    getLohnApplicantBank(user.userId, applicantId),
    getLohnSubmissionReceipt(user.userId, applicantId),
    getLohnCompletionDocument(user.userId, applicantId),
  ]);

  // Progress decides whether completion is offered; a failure throws to
  // app/lohn/error.tsx instead of rendering the page without it.
  if (profileResult.status === "not_found" || progressResult.status === "not_found") {
    notFound();
  }

  const seenDocumentIds = documents.filter((doc) => doc.exportedAt !== null).map((doc) => doc.documentId);

  // Staff Bearbeiten (Lohn): only for applicants already exported to Zvoove
  // (this page's population), in every Lohn state including Erledigt. The
  // database decides on every action; editing never exports anything.
  const editState = await getStaffEditState({ userId: user.userId, role: "lohn" }, applicantId);
  const staffActions: StaffEditActions = {
    loadSection: loadStaffSectionAction,
    saveSection: saveStaffSectionAction,
    loadHistory: getStaffChangeHistoryAction,
  };
  const editRenderer: StaffEditRenderer | undefined =
    editState?.canEdit === true
      ? {
          wrap: (section, node) => (
            <EditableSection applicantId={applicantId} section={section} actions={staffActions} canEdit>
              {node}
            </EditableSection>
          ),
          action: <SectionEditAction />,
        }
      : undefined;

  return (
    <div className="flex flex-col gap-6">
      <LohnApplicantHeader
        review={review}
        action={
          <LohnCompleteButton
            applicantId={applicantId}
            seenDocumentIds={seenDocumentIds}
            canComplete={progressResult.progress.canComplete}
            alreadyCompletedBefore={review.lastCompletedAt !== null}
          />
        }
      />

      <StaffEditStateNotice
        blockMessage={editState?.blockMessage ?? null}
        lohnChangedAfterCompletion={editState?.lohnChangedAfterCompletion ?? false}
        historyAction={<ChangeHistoryDialog applicantId={applicantId} loadHistory={getStaffChangeHistoryAction} />}
      />

      <section className="flex flex-col gap-3" aria-labelledby="lohn-crosscheck-heading">
        <h2 id="lohn-crosscheck-heading" className="text-base font-semibold text-brand-charcoal">
          Exportierte Daten
        </h2>
        {ppFields ? (
          <LohnCrossCheck
            result={buildCrossCheck(
              ppFields,
              review.zvooveResourceType,
              profileResult.profile.isEuCitizen,
              bankResult.status === "found" ? toCrossCheckBank(bankResult.bank) : undefined,
            )}
            edit={editRenderer}
          />
        ) : (
          <Card role="alert" className="p-4 text-sm text-red-600">
            Die Daten dieser Person konnten nicht geladen werden. Bitte versuchen Sie es erneut.
          </Card>
        )}
      </section>

      <LohnApplicantProfileSection profile={profileResult.profile} edit={editRenderer} />

      <div className="flex justify-end">
        <ArchiveApplicantButton
          action={archiveApplicantAction}
          applicantId={applicantId}
          applicantName={formatApplicantName(review.firstName, review.lastName)}
        />
      </div>

      <LohnDocumentsSection
        applicantId={applicantId}
        documents={documents}
        progress={progressResult.progress}
        receipt={receipt}
      />

      {completion?.state === "finalized" && (
        <Card className="p-4">
          <CompletionDocumentCard view={completion} href={`/lohn/applicants/${applicantId}/belehrung-completion`} />
        </Card>
      )}
    </div>
  );
}
