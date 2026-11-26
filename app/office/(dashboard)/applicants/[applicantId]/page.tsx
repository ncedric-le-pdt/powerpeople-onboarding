import type { ReactNode } from "react";
import type { Metadata } from "next";
import { OfficeEditableSection } from "@/components/office/office-editable-section";
import { SectionEditAction } from "@/components/staff-edit/editable-section";
import { ChangeHistoryDialog } from "@/components/staff-edit/change-history-dialog";
import { StaffEditStateNotice } from "@/components/staff-edit/edit-state-notice";
import { getStaffEditState } from "@/lib/staff-edit/service";
import type { StaffEditActions } from "@/lib/staff-edit/action-types";
import type { StaffSection } from "@/lib/staff-edit/field-registry";
import {
  getStaffChangeHistoryAction,
  loadStaffSectionAction,
  saveStaffSectionAction,
} from "./actions";
import { notFound } from "next/navigation";
import { ApplicantDetailHeader } from "@/components/office/applicant-detail-header";
import { ApplicantNavigation } from "@/components/office/applicant-navigation";
import { ApplicantWorkflowSection } from "@/components/office/applicant-workflow-section";
import { ApplicantOverviewSection } from "@/components/office/applicant-overview-section";
import { ApplicantPersonalDataSection } from "@/components/office/applicant-personal-data-section";
import { ApplicantAddressSection } from "@/components/office/applicant-address-section";
import { ApplicantEmploymentSection } from "@/components/office/applicant-employment-section";
import { ApplicantBankSection } from "@/components/office/applicant-bank-section";
import { ApplicantResidenceSection } from "@/components/office/applicant-residence-section";
import { ApplicantTaxSection } from "@/components/office/applicant-tax-section";
import { ApplicantSocialInsuranceSection } from "@/components/office/applicant-social-insurance-section";
import { ApplicantStatusBadge } from "@/components/office/applicant-status-badge";
import { ArchiveApplicantButton } from "@/components/office/archive-applicant-button";
import { archiveApplicantAsOfficeAction } from "./archive-action";
import { describeArchiveSource, describeLifecycleStage } from "@/lib/office/archive-labels";
import { OperationalOutcomeControls } from "@/components/office/operational-outcome-controls";
import { NotAttendedButton } from "@/components/office/not-attended-button";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import { ApplicantDocumentsSection } from "@/components/office/applicant-documents-section";
import { ConnectedInformationRequestsSection } from "@/components/office/connected-information-requests-section";
import { InformationRequestsStateProvider } from "@/components/office/information-requests-state";
import { getOfficeInformationRequestSnapshot } from "@/lib/office/information-request-service";
import { ApplicantSubmissionSection } from "@/components/office/applicant-submission-section";
import { getOfficeApplicantDetail } from "@/lib/office/applicant-detail-service";
import {
  getOfficeApplicantDocumentHistory,
  listUnsentRejectionNotificationDocumentIds,
} from "@/lib/office/document-review-service";
import { listLohnRejectedDocuments } from "@/lib/office/lohn-rejection-service";
import { getOfficeDocumentExportStates } from "@/lib/office/document-export-state-service";
import { getOfficeSubmissionReceipt } from "@/lib/office/submission-receipt-service";
import { describeReceiptGate, isReceiptExportEnabled } from "@/lib/zvoove/outbound/receipt-export-gate";
import { ApplicantExportStateProvider } from "@/components/office/applicant-export-state";
import { getOfficeApplicantWorkflow, getOfficeApplicantWorkflowHistory } from "@/lib/office/applicant-workflow-service";
import {
  getApplicantBackLink,
  parseApplicantNavigationContext,
  type ApplicantNavigationContext,
} from "@/lib/office/applicant-navigation";
import { getOfficeApplicantNavigation, type OfficeApplicantNavigation } from "@/lib/office/applicant-navigation-service";
import type { RawApplicantListSearchParams } from "@/lib/office/applicant-list-params";
import { resolveOfficeBranch } from "@/lib/office/session";
import { canResolveDocumentRequirements } from "@/lib/office/branch-context";
import type { Branch } from "@/lib/data/branches";

export const metadata: Metadata = {
  title: "Bewerber:in | PowerPeople Office",
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type OfficeApplicantDetailPageProps = {
  params: Promise<{ applicantId: string }>;
  searchParams: Promise<RawApplicantListSearchParams>;
};

/**
 * Previous/Next is a convenience on top of the detail page, not part of
 * it: if resolving it fails, the page still renders (without the
 * controls) instead of replacing the whole applicant view with the
 * error boundary. Only a fixed message is logged — the underlying
 * services already log their own error codes.
 */
async function loadNavigation(
  applicantId: string,
  branch: Branch,
  context: ApplicantNavigationContext | null,
): Promise<OfficeApplicantNavigation | null> {
  // Only list/dashboard-section contexts have Previous/Next; the other contexts only drive the back link.
  if (!context || "page" in context) return null;
  try {
    return await getOfficeApplicantNavigation(applicantId, branch, context);
  } catch {
    console.error("Failed to resolve office applicant navigation");
    return null;
  }
}

// Server Component only. applicantId is validated as a UUID *before*
// calling the service — an invalid value never reaches
// getOfficeApplicantDetail()/the RPC layer at all, matching the
// "invalid UUID renders not-found without an unnecessary RPC call"
// requirement. A syntactically valid but unknown UUID is a separate,
// later not-found case: getOfficeApplicantDetail() itself distinguishes
// that from an infrastructure failure (see its own doc comment) —
// { status: "not_found" } here calls notFound(), while a thrown error
// is deliberately left uncaught so it propagates to the existing
// app/office/error.tsx boundary, exactly like every other Office route.
//
// Previous/Next: the URL only names the list the applicant was opened
// from (see parseApplicantNavigationContext); neighbors are resolved
// server-side from that list's own branch-scoped RPC, using the
// session's branch — never anything client-supplied.
export default async function OfficeApplicantDetailPage({ params, searchParams }: OfficeApplicantDetailPageProps) {
  const { applicantId } = await params;

  if (!UUID_PATTERN.test(applicantId)) {
    notFound();
  }

  // layout.tsx is the single place that decides whether this request may
  // reach this page at all (its own verifyOfficeSession() call, which
  // uses the stronger getUser() check). This call resolves only the
  // authorized user's branch — see resolveOfficeBranch()'s own comment
  // for why it deliberately uses getSession() rather than calling
  // verifyOfficeSession() a second time here. If verification fails,
  // layout.tsx has already redirected instead of rendering this page,
  // so this branch is unreachable in practice.
  const session = await resolveOfficeBranch();
  if (!session.valid) {
    return null;
  }

  const result = await getOfficeApplicantDetail(applicantId, session.branch);

  if (result.status === "not_found") {
    notFound();
  }

  const { detail } = result;
  const history = await getOfficeApplicantDocumentHistory(applicantId, session.branch);
  const navigationContext = parseApplicantNavigationContext(await searchParams);
  const [workflow, workflowHistory, navigation, documentExportStates, unsentRejectionNotifications, lohnRejections, receipt, informationRequestSnapshot] = await Promise.all([
    getOfficeApplicantWorkflow(applicantId, session.branch),
    getOfficeApplicantWorkflowHistory(applicantId, session.branch),
    loadNavigation(applicantId, session.branch, navigationContext),
    getOfficeDocumentExportStates(applicantId, session.branch),
    listUnsentRejectionNotificationDocumentIds(applicantId, session.branch),
    listLohnRejectedDocuments(applicantId),
    getOfficeSubmissionReceipt(applicantId, session.branch),
    getOfficeInformationRequestSnapshot(applicantId, session.branch),
  ]);

  // Staff Bearbeiten: the database decides on every action; this only drives
  // which controls and which explanation the page shows.
  const editState = await getStaffEditState(
    { userId: session.userId, role: "office", branch: session.branch },
    applicantId,
  );
  const canEdit = editState?.canEdit === true;
  const staffActions: StaffEditActions = {
    loadSection: loadStaffSectionAction,
    saveSection: saveStaffSectionAction,
    loadHistory: getStaffChangeHistoryAction,
  };
  const editable = (section: StaffSection, content: ReactNode) => (
    <OfficeEditableSection applicantId={applicantId} section={section} actions={staffActions} canEdit={canEdit}>
      {content}
    </OfficeEditableSection>
  );
  const editAction = canEdit ? <SectionEditAction /> : undefined;

  return (
    <ApplicantExportStateProvider>
      <InformationRequestsStateProvider initial={informationRequestSnapshot}>
      <div className="flex flex-col gap-6">
        <ApplicantDetailHeader
          detail={detail}
          backLink={getApplicantBackLink(navigationContext)}
          navigation={navigation ? <ApplicantNavigation {...navigation} /> : undefined}
        />
        <StaffEditStateNotice
          blockMessage={editState?.blockMessage ?? null}
          historyAction={<ChangeHistoryDialog applicantId={applicantId} loadHistory={getStaffChangeHistoryAction} />}
        />
        <ApplicantWorkflowSection applicantId={applicantId} workflow={workflow} history={workflowHistory} />
        <ApplicantOverviewSection detail={detail} />
        {editable("personal", <ApplicantPersonalDataSection detail={detail} headerAction={editAction} />)}
        {editable("address", <ApplicantAddressSection detail={detail} headerAction={editAction} />)}
        {editable("bank", <ApplicantBankSection detail={detail} headerAction={editAction} />)}
        {detail.isEuCitizen === false &&
          editable("residence", <ApplicantResidenceSection detail={detail} headerAction={editAction} />)}
        {editable("employment", <ApplicantEmploymentSection detail={detail} headerAction={editAction} />)}
        {editable("tax", <ApplicantTaxSection detail={detail} headerAction={editAction} />)}
        {editable("insurance", <ApplicantSocialInsuranceSection detail={detail} headerAction={editAction} />)}
        <ApplicantDocumentsSection
          applicantId={applicantId}
          canResolveDocuments={canResolveDocumentRequirements(session.role)}
          documents={detail.documents}
          history={history}
          exportStates={documentExportStates}
          workflowStatus={workflow?.status ?? null}
          unsentRejectionNotificationDocumentIds={unsentRejectionNotifications}
          lohnRejections={lohnRejections}
          receipt={receipt}
          receiptTransferable={
            receipt?.state === "finalized" &&
            (receipt.exportState === "not_exported" || receipt.exportState === "failed") &&
            isReceiptExportEnabled(documentExportStates?.resourceType ?? null)
          }
          receiptGate={describeReceiptGate(documentExportStates?.resourceType ?? null)}
        />
        <ConnectedInformationRequestsSection
          applicantId={applicantId}
          fallback={informationRequestSnapshot.requests}
          canRequest={workflow !== null}
        />
        <ApplicantSubmissionSection detail={detail} />
        {detail.archivedAt && (
          <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-brand-border bg-brand-bg-secondary px-4 py-3 text-sm text-brand-charcoal">
            <span>
              <strong data-testid="lifecycle-location">{describeLifecycleStage(detail.lifecycleStage)}</strong>
              {" · "}Archiviert seit {formatGermanDateTime(detail.archivedAt)} ({describeArchiveSource(detail.archiveSource ?? null, detail.archiveReason ?? null)}). Alle Daten sind unverändert; es werden keine automatischen Nachrichten oder Exporte ausgelöst.
            </span>
            <span className="text-xs text-brand-muted">Das Archiv wird von Lohn verwaltet.</span>
          </div>
        )}
        {/* Manual archiving: Office only for applicants not yet exported to Lohn (the database decides and refuses the
            rest); exported applicants are archived by Lohn. */}
        {!detail.archivedAt && workflow?.status !== "exported" && (
          <div className="flex justify-end">
            <ArchiveApplicantButton
              action={archiveApplicantAsOfficeAction}
              applicantId={applicantId}
              applicantName={formatApplicantName(detail.firstName, detail.lastName)}
            />
          </div>
        )}
        {detail.operationalOutcome && detail.operationalOutcome !== "active" && (
          <p role="status" className="text-sm text-brand-muted">
            Status: {detail.operationalOutcome === "nicht_angetreten" ? "Nicht angetreten" : "Manuell erledigt"}
            {detail.operationalDecidedAt ? ` seit ${formatGermanDateTime(detail.operationalDecidedAt)}` : ""}
          </p>
        )}
        <OperationalOutcomeControls
          variant="detail"
          applicantId={applicantId}
          applicantName={formatApplicantName(detail.firstName, detail.lastName)}
          canMarkNichtAngetreten={detail.canMarkNichtAngetreten === true}
          canMarkManuellErledigt={detail.canMarkManuellErledigt === true}
        />
        {(detail.notAttended || detail.canMarkNotAttended) && (
          <div className="flex items-center gap-3">
            {detail.notAttended ? (
              <ApplicantStatusBadge status={detail.status} notAttended />
            ) : (
              <NotAttendedButton
                variant="prominent"
                applicantId={applicantId}
                applicantName={formatApplicantName(detail.firstName, detail.lastName)}
              />
            )}
          </div>
        )}
      </div>
      </InformationRequestsStateProvider>
    </ApplicantExportStateProvider>
  );
}
