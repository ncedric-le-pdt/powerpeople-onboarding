import Link from "next/link";
import { RestoreApplicantButton } from "@/components/office/restore-applicant-button";
import { HighlightedName } from "@/components/office/find-in-table";
import { formatApplicantName, formatGermanDate, formatGermanDateTime } from "@/lib/office/applicant-labels";
import { OFFICE_ARCHIVE_DETAIL_LINK, archiveDetailHref, type ArchiveDetailLink } from "@/lib/office/archive-detail-link";
import type { ArchivedApplicantItem } from "@/lib/office/archive-service";
import { describeRetentionStatus, describeRemainingArchive } from "@/lib/office/archive-labels";
import { describeArchiveSource, describeReviewStatus } from "@/lib/office/archive-labels";
import { OpenIssuesList, ReviewHistory } from "@/components/office/archive-issue-cells";


const OUTCOME_LABELS: Record<ArchivedApplicantItem["operationalOutcome"], string> = {
  active: "Aktiv",
  nicht_angetreten: "Nicht angetreten",
  manuell_erledigt: "Manuell erledigt",
};

/** Archive list: name and identifier on the left, Wiederherstellen at the opposite (right) end. */
export function ArchiveTable({
  items,
  detailLink = OFFICE_ARCHIVE_DETAIL_LINK,
  readOnly = false,
}: {
  items: ArchivedApplicantItem[];
  /** Where the name links to; defaults to the Office detail page. */
  detailLink?: ArchiveDetailLink;
  /** Hides every state-changing action (Lohn Archiv). */
  readOnly?: boolean;
}) {
  return (
    <div className="relative overflow-x-auto rounded-2xl border border-brand-border bg-white">
      <table className="w-full min-w-[1100px] text-left text-sm">
        <thead className="bg-brand-bg-secondary text-xs uppercase tracking-wide text-brand-muted">
          <tr>
            <th scope="col" className="px-4 py-3">Name</th>
            <th scope="col" className="px-4 py-3">Personalnummer</th>
            <th scope="col" className="px-4 py-3">Standort</th>
            <th scope="col" className="px-4 py-3">Ergebnis</th>
            <th scope="col" className="px-4 py-3">Export</th>
            <th scope="col" className="px-4 py-3">Archiviert am</th>
            <th scope="col" className="px-4 py-3">Offene Unterlagen</th>
            <th scope="col" className="px-4 py-3">Aufbewahrung</th>
            <th scope="col" className="px-4 py-3"><span className="sr-only">Aktion</span></th>
          </tr>
        </thead>
        <tbody className="divide-y divide-brand-border">
          {items.map((item) => {
            const name = formatApplicantName(item.firstName, item.lastName);
            return (
              <tr key={item.applicantId} data-record-id={item.applicantId}>
                <td className="px-4 py-3 font-medium text-brand-charcoal">
                  <Link
                    href={archiveDetailHref(detailLink, item.applicantId)}
                    className="hover:underline focus-visible:underline"
                  >
                    <HighlightedName text={name} />
                  </Link>
                </td>
                <td className="px-4 py-3 text-brand-muted">{item.personalnummer ?? "–"}</td>
                <td className="px-4 py-3 text-brand-muted">{item.branch}</td>
                <td className="px-4 py-3 text-brand-muted">{OUTCOME_LABELS[item.operationalOutcome]}</td>
                <td className="px-4 py-3 text-brand-muted">
                  {item.exported ? `Exportiert · ${formatGermanDateTime(item.exportedAt)}` : "Nicht exportiert"}
                </td>
                <td className="px-4 py-3 text-brand-muted">
                  {formatGermanDateTime(item.archivedAt)}
                  <span className="block text-xs">
                    {item.daysArchived === 1 ? "1 Tag im Archiv" : `${item.daysArchived} Tage im Archiv`}
                  </span>
                  {item.creditedArchiveDays > 0 ? (
                    <span className="block text-xs">{Math.floor(item.creditedArchiveDays)} Tage Inaktivität angerechnet</span>
                  ) : null}
                  {describeRemainingArchive(item.lifecycleStage, item.remainingArchiveDays) ? (
                    <span className="block text-xs" data-testid="remaining-archive">
                      {describeRemainingArchive(item.lifecycleStage, item.remainingArchiveDays)}
                    </span>
                  ) : null}
                  <span className="block text-xs">{describeArchiveSource(item.archiveSource, item.archiveReason)}</span>
                  {item.reactivationCount > 0 ? (
                    <span className="block text-xs">
                      {item.reactivationCount === 1 ? "1× zuvor reaktiviert" : `${item.reactivationCount}× zuvor reaktiviert`}
                    </span>
                  ) : null}
                </td>
                <td className="px-4 py-3">
                  <OpenIssuesList issues={item.openIssues} />
                  {item.reviewStatus !== "none" ? (
                    <span className="mt-1 block text-xs font-medium text-brand-muted">{describeReviewStatus(item.reviewStatus)}</span>
                  ) : null}
                  <ReviewHistory history={item.reviewHistory} />
                </td>
                <td className="px-4 py-3 text-brand-muted">
                  {describeRetentionStatus(item.retentionStatus)}
                  <span className="block text-xs">
                    Aktuelle Archivierung seit {formatGermanDate(item.archivedAt)} · Prüfung ab {formatGermanDate(item.retentionReviewDueAt)}
                  </span>
                </td>
                <td className="px-4 py-3 text-right">
                  {readOnly ? null : <RestoreApplicantButton applicantId={item.applicantId} applicantName={name} />}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
