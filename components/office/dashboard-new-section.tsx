import { DashboardApplicantRow, type DashboardRowActions } from "@/components/office/dashboard-applicant-row";
import { DashboardSection } from "@/components/office/dashboard-section";
import { buildApplicantDetailHref } from "@/lib/office/applicant-navigation";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { OfficeApplicantListItem } from "@/lib/office/applicants-list-service";

type DashboardNewSectionProps = {
  /** Applicants at workflow status "new" only (see listOfficeDashboardNewApplicants). */
  /** Per applicant: which outcome actions are applicable (from the database). */
  actions?: Record<string, DashboardRowActions>;
  items: OfficeApplicantListItem[];
};

/**
 * "Neu eingereicht" — the applicants behind the "Neu" KPI card (workflow
 * status "new"), most recently active first. Only that status belongs
 * here; exported/export-ready/in-Nachreichung applicants have their own
 * sections, so no status badge is needed.
 */
export function DashboardNewSection({ items, actions }: DashboardNewSectionProps) {
  return (
    <DashboardSection
      title="Neu eingereicht"
      emptyMessage="Keine neuen Einreichungen."
      isEmpty={items.length === 0}
    >
      {items.map((item, index) => (
        <DashboardApplicantRow
          key={item.applicantId}
          applicantId={item.applicantId}
          name={formatApplicantName(item.firstName, item.lastName)}
          href={buildApplicantDetailHref(item.applicantId, { source: "dashboard-new", position: index })}
          meta={formatGermanDateTime(item.lastActivityAt ?? item.createdAt)}
          actions={actions?.[item.applicantId]}
        />
      ))}
    </DashboardSection>
  );
}
