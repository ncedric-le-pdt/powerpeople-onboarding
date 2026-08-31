import Link from "next/link";
import { DashboardSection } from "@/components/office/dashboard-section";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { OfficeExportedItem } from "@/lib/office/dashboard-service";

type DashboardExportedSectionProps = {
  items: OfficeExportedItem[];
};

/**
 * "Exportiert" — every applicant currently at workflow status
 * 'exported', most recently exported first. Mirrors
 * DashboardExportReadySection exactly (same shell, same row shape),
 * one status down the export flow: Exportbereit -> Export -> Exportiert.
 */
export function DashboardExportedSection({ items }: DashboardExportedSectionProps) {
  return (
    <DashboardSection
      title="Exportiert"
      emptyMessage="Noch keine exportierten Bewerber:innen."
      isEmpty={items.length === 0}
    >
      {items.map((item) => (
        <Link
          key={item.applicantId}
          href={`/office/applicants/${item.applicantId}`}
          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-3 outline-none transition hover:bg-brand-bg-secondary/60 focus-visible:bg-brand-bg-secondary/60 sm:px-5"
        >
          <span className="font-medium text-brand-charcoal">
            {formatApplicantName(item.firstName, item.lastName)}
          </span>
          <span className="text-xs text-brand-muted">{formatGermanDateTime(item.exportedAt)}</span>
        </Link>
      ))}
    </DashboardSection>
  );
}
