import Link from "next/link";
import { DashboardSection } from "@/components/office/dashboard-section";
import { WorkflowStatusBadge } from "@/components/office/workflow-status-badge";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { OfficeRecentlySubmittedItem } from "@/lib/office/dashboard-service";

type DashboardRecentSubmittedSectionProps = {
  items: OfficeRecentlySubmittedItem[];
};

/**
 * "Neu eingereicht" — the dashboard's sole "recent activity" widget,
 * replacing the former "Benötigt Aufmerksamkeit" + "Zuletzt eingereicht"
 * pair. Same data/query as the old "Zuletzt eingereicht" section (top
 * 10 most recently submitted applicants, already ordered by the RPC) —
 * only the title and its role on the page changed, not the underlying
 * query.
 */
export function DashboardRecentSubmittedSection({ items }: DashboardRecentSubmittedSectionProps) {
  return (
    <DashboardSection
      title="Neu eingereicht"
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
