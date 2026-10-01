import Link from "next/link";
import { DashboardSection } from "@/components/office/dashboard-section";
import { buildApplicantDetailHref } from "@/lib/office/applicant-navigation";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { OfficeExportReadyItem } from "@/lib/office/dashboard-service";

type DashboardExportReadySectionProps = {
  items: OfficeExportReadyItem[];
};

/**
 * "Exportbereit" (Ticket 5.13.5 §6) — every applicant currently at
 * workflow status export_ready, most recently marked first. Display
 * only: no export generation here (Ticket 5.13.6).
 */
export function DashboardExportReadySection({ items }: DashboardExportReadySectionProps) {
  return (
    <DashboardSection
      title="Exportbereit"
      emptyMessage="Aktuell keine exportbereiten Bewerber:innen."
      isEmpty={items.length === 0}
    >
      {items.map((item, index) => (
        <Link
          key={item.applicantId}
          href={buildApplicantDetailHref(item.applicantId, { source: "dashboard-export-ready", position: index })}
          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-3 outline-none transition hover:bg-brand-bg-secondary/60 focus-visible:bg-brand-bg-secondary/60 sm:px-5"
        >
          <span className="font-medium text-brand-charcoal">
            {formatApplicantName(item.firstName, item.lastName)}
          </span>
          <span className="text-xs text-brand-muted">{formatGermanDateTime(item.exportReadyAt)}</span>
        </Link>
      ))}
    </DashboardSection>
  );
}
