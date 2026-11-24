import Link from "next/link";
import { RestoreApplicantButton } from "@/components/office/restore-applicant-button";
import { ResolveRetentionReviewButton } from "@/components/office/resolve-retention-review-button";
import { OpenIssuesList, ReviewHistory } from "@/components/office/archive-issue-cells";
import { HighlightedName } from "@/components/office/find-in-table";
import { formatApplicantName, formatGermanDate } from "@/lib/office/applicant-labels";
import { OFFICE_ARCHIVE_DETAIL_LINK, archiveDetailHref, type ArchiveDetailLink } from "@/lib/office/archive-detail-link";
import type { ArchivedApplicantItem } from "@/lib/office/archive-service";
import { describeReviewStatus } from "@/lib/office/archive-labels";


/**
 * Retention: the archived applicants that reached the retention threshold and still have an unresolved
 * document issue or answered information request. A subset of Archiv with the same actions available:
 * Wiederherstellen, or "Prüfung abschließen" (a recorded decision that keeps the person in Archiv).
 */
export function RetentionTable({
  items,
  detailLink = OFFICE_ARCHIVE_DETAIL_LINK,
  readOnly = false,
}: {
  items: ArchivedApplicantItem[];
  detailLink?: ArchiveDetailLink;
  /** Hides Wiederherstellen and Prüfung abschließen (Lohn Aufbewahrung). */
  readOnly?: boolean;
}) {
  return (
    <div className="relative overflow-x-auto rounded-2xl border border-brand-border bg-white">
      <table className="w-full min-w-[960px] text-left text-sm">
        <thead className="bg-brand-bg-secondary text-xs uppercase tracking-wide text-brand-muted">
          <tr>
            <th scope="col" className="px-4 py-3">Name</th>
            <th scope="col" className="px-4 py-3">Archiviert am</th>
            <th scope="col" className="px-4 py-3">Tage im Archiv</th>
            <th scope="col" className="px-4 py-3">Offene Unterlagen und Anfragen</th>
            <th scope="col" className="px-4 py-3">Prüfstatus</th>
            <th scope="col" className="px-4 py-3"><span className="sr-only">Aktionen</span></th>
          </tr>
        </thead>
        <tbody className="divide-y divide-brand-border">
          {items.map((item) => {
            const name = formatApplicantName(item.firstName, item.lastName);
            return (
              <tr key={item.applicantId} data-record-id={item.applicantId}>
                <td className="px-4 py-3 font-medium text-brand-charcoal">
                  <Link href={archiveDetailHref(detailLink, item.applicantId)} className="hover:underline focus-visible:underline">
                    <HighlightedName text={name} />
                  </Link>
                  <span className="block text-xs font-normal text-brand-muted">{item.personalnummer ?? "–"} · {item.branch}</span>
                </td>
                <td className="px-4 py-3 text-brand-muted">{formatGermanDate(item.archivedAt)}</td>
                <td className="px-4 py-3 text-brand-muted">{item.daysArchived}</td>
                <td className="px-4 py-3">
                  <OpenIssuesList issues={item.openIssues} />
                </td>
                <td className="px-4 py-3 text-brand-muted">
                  {describeReviewStatus(item.reviewStatus)}
                  <ReviewHistory history={item.reviewHistory} />
                </td>
                <td className="px-4 py-3">
                  {readOnly ? null : (
                    <span className="flex flex-col items-end gap-2">
                      <ResolveRetentionReviewButton applicantId={item.applicantId} applicantName={name} />
                      <RestoreApplicantButton applicantId={item.applicantId} applicantName={name} />
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
