import Link from "next/link";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { BelehrungenView, OfficeBelehrungListItem } from "@/lib/office/belehrungen-types";

const DATE_COLUMN: Record<BelehrungenView, { header: string; pick: (item: OfficeBelehrungListItem) => string | null }> = {
  exportiert: { header: "Exportiert am", pick: (item) => item.exportedAt },
  geschickt: { header: "Geschickt am", pick: (item) => item.invitedAt },
  noch_offen: { header: "Geschickt am", pick: (item) => item.invitedAt },
  abgegeben: { header: "Abgegeben am", pick: (item) => item.submittedAt },
};

/**
 * Display-only employee table for the Lohn Belehrungen section: name, Personalnummer and one view-specific
 * date. No checkboxes, no send button, no links to Office pages: Lohn only reads. Names link to the permitted Lohn detail page.
 */
export function BelehrungenReadOnlyTable({
  view,
  items,
  detailBasePath,
}: {
  view: BelehrungenView;
  items: OfficeBelehrungListItem[];
  /** When set, the name links to `${detailBasePath}/${applicantId}` (Lohn: /lohn/applicants). */
  detailBasePath?: string;
}) {
  const dateColumn = DATE_COLUMN[view];
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm" data-testid="readonly-belehrungen-table">
        <thead>
          <tr className="border-b border-brand-border text-xs uppercase tracking-wide text-brand-muted">
            <th scope="col" className="px-4 py-3 font-medium sm:px-5">Name</th>
            <th scope="col" className="px-4 py-3 font-medium sm:px-5">Personalnummer</th>
            <th scope="col" className="px-4 py-3 font-medium sm:px-5">{dateColumn.header}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-brand-border">
          {items.map((item) => (
            <tr key={item.applicantId} data-testid="readonly-row">
              <td className="px-4 py-3 font-medium text-brand-charcoal sm:px-5">
                {detailBasePath ? (
                  <Link href={`${detailBasePath}/${item.applicantId}`} className="hover:text-brand-pink">
                    {formatApplicantName(item.firstName, item.lastName)}
                  </Link>
                ) : (
                  formatApplicantName(item.firstName, item.lastName)
                )}
                {item.isHistorical && (
                  <span
                    className="ml-2 inline-block rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900"
                    title="Vor dem Start der digitalen Belehrung exportiert; Papier-Belehrung bereits unterschrieben."
                  >
                    Historisch (Papier)
                  </span>
                )}
              </td>
              <td className="px-4 py-3 text-brand-charcoal sm:px-5">{item.personalnummer}</td>
              <td className="px-4 py-3 text-brand-muted sm:px-5">{formatGermanDateTime(dateColumn.pick(item))}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
