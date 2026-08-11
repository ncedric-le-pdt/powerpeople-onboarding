import { clsx } from "clsx";
import { formatWorkflowStatusLabel } from "@/lib/office/applicant-labels";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";

const WORKFLOW_STATUS_STYLES: Record<OfficeWorkflowStatus, string> = {
  submitted: "bg-blue-100 text-blue-800",
  in_review: "bg-amber-100 text-amber-800",
  clarification_required: "bg-orange-100 text-orange-800",
  applicant_corrected: "bg-purple-100 text-purple-800",
  approved: "bg-green-100 text-green-800",
  export_ready: "bg-emerald-100 text-emerald-800",
};

const NOT_STARTED_STYLE = "bg-brand-bg-secondary text-brand-muted";

type WorkflowStatusBadgeProps = {
  status: OfficeWorkflowStatus | null;
};

/**
 * Status is never conveyed by color alone (Ticket 5.13.4 §19) — the
 * German label text is always present alongside the background color.
 * null (no workflow started yet, i.e. the applicant is still
 * 'in_progress') renders as a neutral "–" badge, the same visual
 * treatment ApplicantStatusBadge already uses for 'archived'.
 */
export function WorkflowStatusBadge({ status }: WorkflowStatusBadgeProps) {
  return (
    <span
      className={clsx(
        "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium",
        status === null ? NOT_STARTED_STYLE : WORKFLOW_STATUS_STYLES[status],
      )}
    >
      {formatWorkflowStatusLabel(status)}
    </span>
  );
}
