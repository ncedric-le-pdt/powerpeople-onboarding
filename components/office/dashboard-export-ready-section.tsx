import { DashboardApplicantRow, type DashboardRowActions } from "@/components/office/dashboard-applicant-row";
import { DashboardSection } from "@/components/office/dashboard-section";
import { buildApplicantDetailHref } from "@/lib/office/applicant-navigation";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { OfficeExportReadyItem } from "@/lib/office/dashboard-service";

type DashboardExportReadySectionProps = {
  /** Per applicant: which outcome actions are applicable (from the database). */
  actions?: Record<string, DashboardRowActions>;
  items: OfficeExportReadyItem[];
};

/**
 * "Exportbereit" (Ticket 5.13.5 §6) — every applicant currently at
 * workflow status export_ready, most recently marked first. Display
 * only: no export generation here (Ticket 5.13.6).
 */
export function DashboardExportReadySection({ items, actions }: DashboardExportReadySectionProps) {
  return (
    <DashboardSection
      title="Exportbereit"
      emptyMessage="Aktuell keine exportbereiten Bewerber:innen."
      isEmpty={items.length === 0}
    >
      {items.map((item, index) => (
        <DashboardApplicantRow
          key={item.applicantId}
          applicantId={item.applicantId}
          name={formatApplicantName(item.firstName, item.lastName)}
          href={buildApplicantDetailHref(item.applicantId, { source: "dashboard-export-ready", position: index })}
          meta={formatGermanDateTime(item.exportReadyAt)}
          actions={actions?.[item.applicantId]}
        />
      ))}
    </DashboardSection>
  );
}
