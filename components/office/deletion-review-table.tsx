import Link from "next/link";
import { RestoreApplicantButton } from "@/components/office/restore-applicant-button";
import { ReviewHistory } from "@/components/office/archive-issue-cells";
import { formatApplicantName, formatGermanDate, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { ArchivedApplicantItem } from "@/lib/office/archive-service";
import { describeHandoffStatus } from "@/lib/office/archive-labels";

/**
 * Löschprüfung: archived applicants whose retention handoff is ready for review, with nothing unresolved and
 * no active hold. This is review material only: there is no delete action here and "bereit" is not a release
 * to delete. Wiederherstellen (existing) is the only action.
 */
export function DeletionReviewTable({ items }: { items: ArchivedApplicantItem[] }) {
  return (
    <div className="relative overflow-x-auto rounded-2xl border border-brand-border bg-white">
      <table className="w-full min-w-[960px] text-left text-sm">
        <thead className="bg-brand-bg-secondary text-xs uppercase tracking-wide text-brand-muted">
          <tr>
            <th scope="col" className="px-4 py-3">Name</th>
            <th scope="col" className="px-4 py-3">Standort</th>
            <th scope="col" className="px-4 py-3">Archiviert am</th>
            <th scope="col" className="px-4 py-3">Handoff-Status</th>
            <th scope="col" className="px-4 py-3">Prüfungen</th>
            <th scope="col" className="px-4 py-3"><span className="sr-only">Aktion</span></th>
          </tr>
        </thead>
        <tbody className="divide-y divide-brand-border">
          {items.map((item) => {
            const name = formatApplicantName(item.firstName, item.lastName);
            return (
              <tr key={item.applicantId}>
                <td className="px-4 py-3 font-medium text-brand-charcoal">
                  <Link href={`/office/applicants/${item.applicantId}?from=archive`} className="hover:underline focus-visible:underline">
                    {name}
                  </Link>
                  <span className="block text-xs font-normal text-brand-muted">{item.personalnummer ?? "–"}</span>
                </td>
                <td className="px-4 py-3 text-brand-muted">{item.branch}</td>
                <td className="px-4 py-3 text-brand-muted">
                  {formatGermanDate(item.archivedAt)}
                  <span className="block text-xs">{item.daysArchived === 1 ? "1 Tag im Archiv" : `${item.daysArchived} Tage im Archiv`}</span>
                </td>
                <td className="px-4 py-3 text-brand-muted">
                  {describeHandoffStatus(item.handoffStatus)}
                  {item.retentionHandedOffAt ? (
                    <span className="block text-xs">Übergeben {formatGermanDateTime(item.retentionHandedOffAt)}</span>
                  ) : null}
                  <span className="block text-xs">Keine offenen Punkte, keine aktive Sperre</span>
                </td>
                <td className="px-4 py-3 text-brand-muted">
                  {item.reviewHistory.length === 0 ? <span>Keine Prüfung erforderlich</span> : null}
                  <ReviewHistory history={item.reviewHistory} />
                </td>
                <td className="px-4 py-3 text-right">
                  <RestoreApplicantButton applicantId={item.applicantId} applicantName={name} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
