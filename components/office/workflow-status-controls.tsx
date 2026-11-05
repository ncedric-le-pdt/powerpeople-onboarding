"use client";

import { useState } from "react";
import { WorkflowStatusBadge } from "@/components/office/workflow-status-badge";
import { WorkflowActions } from "@/components/office/workflow-actions";
import { ExportActions } from "@/components/office/export-actions";
import { ZvooveExportActions } from "@/components/office/zvoove-export-actions";
import { useApplicantExportState } from "@/components/office/applicant-export-state";
import { useInformationRequestsState } from "@/components/office/information-requests-state";
import { ExportHistoryDialog } from "@/components/office/export-history-dialog";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import type {
  OfficeApplicantWorkflow,
  OfficeTransitionedWorkflowState,
  OfficeWorkflowStatus,
} from "@/lib/office/applicant-workflow-service";

type WorkflowStatusControlsProps = {
  applicantId: string;
  workflow: OfficeApplicantWorkflow | null;
  /**
   * Number of workflow events in the server-rendered Verlauf. Every
   * successful transition writes exactly one event, so this only grows
   * and tells whether server data is at least as new as a transition
   * shown from its action result.
   */
  serverEventCount: number;
};

type TransitionOverride = {
  /** Server event count at which server data includes this transition. */
  expectedEventCount: number;
  status: OfficeWorkflowStatus;
  clarificationReason: string | null;
};

/**
 * The status-dependent part of the Prüfstatus card: header badge,
 * Rückfragegrund, the transition buttons, and the export controls whose
 * availability depends on the status (Zvoove transfer, ZIP export,
 * Exportverlauf).
 *
 * After a successful transition this shows the state the Server Action
 * returned (the state the database just committed) immediately. It does
 * not wait for router.refresh(): in production builds a refresh after a
 * Server Action was observed to fetch the correct updated page and then
 * intermittently never apply it, leaving the card on its old status.
 *
 * The returned state is used until the server-rendered data is at least
 * as new as it, judged by the monotonic workflow event count, not merely
 * "different": after several quick transitions, a refresh from an
 * earlier one can still arrive late with older data, and must never move
 * the card backwards. A failed transition never reaches onTransitioned,
 * so the card is never changed optimistically. "Letzte Änderung" and the
 * Verlauf list are secondary and still come from the server render.
 */
export function WorkflowStatusControls({ applicantId, workflow, serverEventCount }: WorkflowStatusControlsProps) {
  const [override, setOverride] = useState<TransitionOverride | null>(null);
  const { reportApplicantExported } = useApplicantExportState();
  const { externalTransition } = useInformationRequestsState();
  const [handledExternalId, setHandledExternalId] = useState(0);

  const active = workflow !== null && override !== null && override.expectedEventCount > serverEventCount ? override : null;
  const status = active?.status ?? workflow?.status ?? null;
  const clarificationReason = active ? active.clarificationReason : (workflow?.clarificationReason ?? null);

  function handleTransitioned(state: OfficeTransitionedWorkflowState) {
    setOverride({
      expectedEventCount: (active?.expectedEventCount ?? serverEventCount) + 1,
      status: state.status,
      // Only a transition into missing_info_requested writes a new reason;
      // every other transition leaves the stored (= displayed) one unchanged.
      clarificationReason: state.newClarificationReason ?? clarificationReason,
    });
  }

  // A request created from the request section moved the Prüfstatus: show it
  // like any other returned transition (adjusting state during render, once
  // per reported transition).
  if (externalTransition && externalTransition.id !== handledExternalId) {
    setHandledExternalId(externalTransition.id);
    handleTransitioned(externalTransition.workflow);
  }

  // A confirmed export moves export_ready -> exported and writes exactly
  // one workflow event, like every other transition — same override
  // mechanism, so the badge and the export controls follow at once.
  function handleExported() {
    setOverride({
      expectedEventCount: (active?.expectedEventCount ?? serverEventCount) + 1,
      status: "exported",
      clarificationReason,
    });
    reportApplicantExported();
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-brand-charcoal">Prüfstatus</h2>
        <WorkflowStatusBadge status={status} />
      </div>

      {workflow === null || status === null ? (
        <p className="text-sm text-brand-muted">Die Bewerbung wurde noch nicht eingereicht.</p>
      ) : (
        <>
          <p className="text-sm text-brand-muted">Letzte Änderung: {formatGermanDateTime(workflow.updatedAt)}</p>

          {clarificationReason && (
            <div className="rounded-lg bg-orange-50 p-3 text-sm text-brand-charcoal">
              <span className="font-medium">Rückfragegrund:</span> {clarificationReason}
            </div>
          )}

          <WorkflowActions
            applicantId={applicantId}
            status={status}
            onTransitioned={handleTransitioned}
          />
          <ZvooveExportActions applicantId={applicantId} status={status} onExported={handleExported} />
          <ExportActions applicantId={applicantId} status={status} />
          {/* Shown once an export has become possible (export_ready) and stays visible after the applicant is actually exported — the history itself doesn't disappear just because ExportActions' own button does. */}
          {(status === "export_ready" || status === "exported") && (
            <div className="flex justify-start">
              <ExportHistoryDialog applicantId={applicantId} />
            </div>
          )}
        </>
      )}
    </>
  );
}
