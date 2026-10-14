import { clsx } from "clsx";
import { formatApplicantStatusLabel } from "@/lib/office/applicant-labels";
import type { OfficeApplicantStatus } from "@/lib/office/applicants-list-service";

const STATUS_STYLES: Record<OfficeApplicantStatus, string> = {
  in_progress: "bg-amber-100 text-amber-800",
  submitted: "bg-blue-100 text-blue-800",
  completed: "bg-green-100 text-green-800",
  archived: "bg-brand-bg-secondary text-brand-muted",
};

type ApplicantStatusBadgeProps = {
  status: OfficeApplicantStatus;
  /** Marked "Nicht angetreten" by Office; only meaningful while the applicant is still in progress. */
  notAttended?: boolean;
};

export function ApplicantStatusBadge({ status, notAttended = false }: ApplicantStatusBadgeProps) {
  if (notAttended && status === "in_progress") {
    return (
      <span className="inline-flex items-center rounded-full bg-brand-bg-secondary px-2.5 py-0.5 text-xs font-medium text-brand-muted">
        Nicht angetreten
      </span>
    );
  }
  return (
    <span
      className={clsx(
        "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium",
        STATUS_STYLES[status],
      )}
    >
      {formatApplicantStatusLabel(status)}
    </span>
  );
}
