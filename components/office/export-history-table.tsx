import Link from "next/link";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { OfficeExportHistoryListItem } from "@/lib/office/export-history-service";

type ExportHistoryTableProps = {
  items: OfficeExportHistoryListItem[];
};

/** office_list_export_history already resolves generated_by to a name server-side — null only means the office account no longer resolves to one, never a raw id to fall back to. */
const UNKNOWN_OFFICE_USER_LABEL = "Unbekannt";

/**
 * Global (cross-applicant) export history table — the /office/export-history
 * counterpart to ExportHistoryDialog's own per-applicant list, same
 * underlying applicant_export_history data via a different, paginated
 * RPC (office_list_export_history). Newest first is enforced by the
 * RPC itself, not here. The applicant name links to that applicant's
 * own detail page, consistent with ApplicantTable's own row-navigation
 * convention — the only "raw id" this table ever surfaces is
 * applicantId as a link target (href), never rendered as visible text.
 */
export function ExportHistoryTable({ items }: ExportHistoryTableProps) {
  return (
    <div className="overflow-x-auto rounded-2xl border border-brand-border bg-white">
      <table className="w-full min-w-[900px] text-left text-sm">
        <thead className="border-b border-brand-border bg-brand-bg-secondary text-xs uppercase tracking-wide text-brand-muted">
          <tr>
            <th scope="col" className="px-4 py-3">
              Exportiert am
            </th>
            <th scope="col" className="px-4 py-3">
              Bewerber:in
            </th>
            <th scope="col" className="px-4 py-3">
              Export-Datei
            </th>
            <th scope="col" className="px-4 py-3">
              Version
            </th>
            <th scope="col" className="px-4 py-3">
              Erstellt von
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-brand-border">
          {items.map((item) => {
            const applicantName = formatApplicantName(item.firstName, item.lastName);
            return (
              <tr key={item.exportId} className="hover:bg-brand-bg-secondary/60">
                <td className="px-4 py-3 text-brand-muted">{formatGermanDateTime(item.generatedAt)}</td>
                <td className="px-4 py-3 font-medium text-brand-charcoal">
                  <Link
                    href={`/office/applicants/${item.applicantId}`}
                    className="text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
                  >
                    {applicantName}
                  </Link>
                </td>
                <td className="break-all px-4 py-3 text-brand-muted">{item.generatedFilename}</td>
                <td className="px-4 py-3 text-brand-muted">{item.exportVersion}</td>
                <td className="px-4 py-3 text-brand-muted">{item.generatedByName ?? UNKNOWN_OFFICE_USER_LABEL}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
