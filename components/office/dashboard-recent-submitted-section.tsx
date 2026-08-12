import Link from "next/link";
import { DashboardSection } from "@/components/office/dashboard-section";
import { WorkflowStatusBadge } from "@/components/office/workflow-status-badge";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { OfficeRecentlySubmittedItem } from "@/lib/office/dashboard-service";

type DashboardRecentSubmittedSectionProps = {
  items: OfficeRecentlySubmittedItem[];
};

/** "Zuletzt eingereicht" (Ticket 5.13.5 §5) — top 10, most recent first (already ordered by the RPC). */
export function DashboardRecentSubmittedSection({ items }: DashboardRecentSubmittedSectionProps) {
  return (
    <DashboardSection
      title="Zuletzt eingereicht"
      emptyMessage="Keine neuen Einreichungen."
      isEmpty={items.length === 0}
    >
      {items.map((item) => (
        <Link
          key={item.applicantId}
          href={`/office/applicants/${item.applicantId}`}
          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-3 outline-none transition hover:bg-brand-bg-secondary/60 focus-visible:bg-brand-bg-secondary/60 sm:px-5"
        >
          <div className="flex flex-col gap-0.5">
            <span className="font-medium text-brand-charcoal">
              {formatApplicantName(item.firstName, item.lastName)}
            </span>
            <span className="text-xs text-brand-muted">{formatGermanDateTime(item.submittedAt)}</span>
          </div>
          <WorkflowStatusBadge status={item.workflowStatus} />
        </Link>
      ))}
    </DashboardSection>
  );
}
