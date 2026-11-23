import { DashboardApplicantRow, type DashboardRowActions } from "@/components/office/dashboard-applicant-row";
import { DashboardSection } from "@/components/office/dashboard-section";
import { buildApplicantDetailHref } from "@/lib/office/applicant-navigation";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { OfficeExportedItem } from "@/lib/office/dashboard-service";

type DashboardExportedSectionProps = {
  /** Per applicant: which outcome actions are applicable (from the database). */
  actions?: Record<string, DashboardRowActions>;
  items: OfficeExportedItem[];
};

/**
 * "Zuletzt exportiert" — the (at most) six applicants with the most
 * recent successful direct zvoove export, newest first. Filtering and the
 * limit of six are applied by office_get_dashboard_summary; older exports
 * stay available through the applicant list and the export history.
 * Same shell and row shape as DashboardExportReadySection.
 */
export function DashboardExportedSection({ items, actions }: DashboardExportedSectionProps) {
  return (
    <DashboardSection
      title="Zuletzt exportiert"
      emptyMessage="Noch keine erfolgreichen Exporte."
      isEmpty={items.length === 0}
    >
      {items.map((item, index) => (
        <DashboardApplicantRow
          key={item.applicantId}
          applicantId={item.applicantId}
          name={formatApplicantName(item.firstName, item.lastName)}
          href={buildApplicantDetailHref(item.applicantId, { source: "dashboard-exported", position: index })}
          meta={formatGermanDateTime(item.exportedAt)}
          actions={actions?.[item.applicantId]}
        />
      ))}
    </DashboardSection>
  );
}
