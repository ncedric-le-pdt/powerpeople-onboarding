import Link from "next/link";
import { DashboardSection } from "@/components/office/dashboard-section";
import { buildApplicantDetailHref } from "@/lib/office/applicant-navigation";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { OfficeApplicantListItem } from "@/lib/office/applicants-list-service";

type DashboardNewSectionProps = {
  /** Applicants at workflow status "new" only (see listOfficeDashboardNewApplicants). */
  items: OfficeApplicantListItem[];
};

/**
 * "Neu eingereicht" — the applicants behind the "Neu" KPI card (workflow
 * status "new"), most recently active first. Only that status belongs
 * here; exported/export-ready/in-Nachreichung applicants have their own
 * sections, so no status badge is needed.
 */
export function DashboardNewSection({ items }: DashboardNewSectionProps) {
  return (
    <DashboardSection
      title="Neu eingereicht"
      emptyMessage="Keine neuen Einreichungen."
      isEmpty={items.length === 0}
    >
      {items.map((item, index) => (
        <Link
          key={item.applicantId}
          href={buildApplicantDetailHref(item.applicantId, { source: "dashboard-new", position: index })}
          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-3 outline-none transition hover:bg-brand-bg-secondary/60 focus-visible:bg-brand-bg-secondary/60 sm:px-5"
        >
          <span className="font-medium text-brand-charcoal">
            {formatApplicantName(item.firstName, item.lastName)}
          </span>
          <span className="text-xs text-brand-muted">{formatGermanDateTime(item.lastActivityAt ?? item.createdAt)}</span>
        </Link>
      ))}
    </DashboardSection>
  );
}
