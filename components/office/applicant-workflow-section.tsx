import { WorkflowStatusBadge } from "@/components/office/workflow-status-badge";
import { WorkflowActions } from "@/components/office/workflow-actions";
import { ExportActions } from "@/components/office/export-actions";
import { ZvooveExportActions } from "@/components/office/zvoove-export-actions";
import { ExportHistoryDialog } from "@/components/office/export-history-dialog";
import { formatGermanDateTime, formatWorkflowStatusLabel } from "@/lib/office/applicant-labels";
import type { OfficeApplicantWorkflow, OfficeWorkflowEvent } from "@/lib/office/applicant-workflow-service";

type ApplicantWorkflowSectionProps = {
  applicantId: string;
  workflow: OfficeApplicantWorkflow | null;
  history: OfficeWorkflowEvent[];
};

/**
 * "Prüfstatus" card (Ticket 5.13.4 §15) — placed near the top of the
 * applicant detail page, separate from and never overloading the
 * existing applicant technical-status badge in ApplicantDetailHeader.
 * workflow === null means no Office review has started yet (the
 * applicant is still 'in_progress') — rendered as an explicit message,
 * not an empty/missing card, so the page layout stays consistent
 * regardless of applicant state.
 */
export function ApplicantWorkflowSection({ applicantId, workflow, history }: ApplicantWorkflowSectionProps) {
  return (
    <section className="flex flex-col gap-4 rounded-xl border border-brand-border bg-white p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-brand-charcoal">Prüfstatus</h2>
        <WorkflowStatusBadge status={workflow?.status ?? null} />
      </div>

      {workflow === null ? (
        <p className="text-sm text-brand-muted">Die Bewerbung wurde noch nicht eingereicht.</p>
      ) : (
        <>
          <p className="text-sm text-brand-muted">Letzte Änderung: {formatGermanDateTime(workflow.updatedAt)}</p>

          {workflow.clarificationReason && (
            <div className="rounded-lg bg-orange-50 p-3 text-sm text-brand-charcoal">
              <span className="font-medium">Rückfragegrund:</span> {workflow.clarificationReason}
            </div>
          )}

          <WorkflowActions applicantId={applicantId} status={workflow.status} />
          <ZvooveExportActions applicantId={applicantId} status={workflow.status} />
          <ExportActions applicantId={applicantId} status={workflow.status} />
          {/* Shown once an export has become possible (export_ready) and stays visible after the applicant is actually exported — the history itself doesn't disappear just because ExportActions' own button does. */}
          {(workflow.status === "export_ready" || workflow.status === "exported") && (
            <div className="flex justify-start">
              <ExportHistoryDialog applicantId={applicantId} />
            </div>
          )}

          {history.length > 0 && (
            <div className="flex flex-col gap-2 border-t border-brand-border pt-3">
              <h3 className="text-sm font-semibold text-brand-charcoal">Verlauf</h3>
              <ul className="flex flex-col gap-1.5 text-sm text-brand-muted">
                {history.map((event) => (
                  <li key={event.eventId}>
                    {formatGermanDateTime(event.createdAt)} —{" "}
                    {event.fromStatus ? `${formatWorkflowStatusLabel(event.fromStatus)} → ` : ""}
                    {formatWorkflowStatusLabel(event.toStatus)}
                    {/*
                      office_transition_applicant_workflow (the only
                      product path that ever writes this table) sets a
                      non-null reason exclusively for the
                      "missing_info_requested" transition (the
                      Rückfragegrund) — every other transition it can
                      produce always writes reason=null. A non-null
                      reason on any OTHER transition can therefore only
                      come from a direct, out-of-band administrative
                      write (e.g. a one-time controlled-test reset),
                      never from normal Office usage, so it's excluded
                      from this normal Office-facing Verlauf without
                      needing to name any specific applicant or match
                      any specific note text.
                    */}
                    {event.reason && event.toStatus === "missing_info_requested" ? `: „${event.reason}“` : ""}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  );
}
