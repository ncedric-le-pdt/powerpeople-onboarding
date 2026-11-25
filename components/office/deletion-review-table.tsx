"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { RestoreApplicantButton } from "@/components/office/restore-applicant-button";
import { ReviewHistory } from "@/components/office/archive-issue-cells";
import { BulkActionBar, type BulkAction } from "@/components/office/bulk-action-bar";
import { useRowSelection } from "@/components/office/use-row-selection";
import { HighlightedName } from "@/components/office/find-in-table";
import { formatApplicantName, formatGermanDate, formatGermanDateTime } from "@/lib/office/applicant-labels";
import { OFFICE_ARCHIVE_DETAIL_LINK, archiveDetailHref, type ArchiveDetailLink } from "@/lib/office/archive-detail-link";
import type { ArchivedApplicantItem } from "@/lib/office/archive-service";
import { describeHandoffStatus } from "@/lib/office/archive-labels";

// Deletion is not available yet. The button stays visible so Office can see where it will live, but it is
// permanently disabled and nothing is wired to it: no handler, no request, no server action.
const BULK_ACTIONS: BulkAction[] = [
  {
    key: "delete",
    label: "Löschen",
    disabledReason:
      "Löschen ist noch nicht verfügbar. Die endgültige Löschung ist nicht freigegeben; die Auswahl ändert keine Daten und löst nichts aus.",
  },
];

/**
 * Löschprüfung: archived applicants whose retention handoff is ready for review, with nothing unresolved and
 * no active hold. This is review material only: "bereit" is not a release to delete. Rows can be selected
 * (individually or the whole page) and counted, but the Löschen button is permanently disabled and no
 * deletion exists anywhere. Selection only holds ids the server rendered for this branch and page.
 * Wiederherstellen (existing) is the only working action.
 */

export function DeletionReviewTable({
  items,
  detailLink = OFFICE_ARCHIVE_DETAIL_LINK,
  readOnly = false,
  handoffEnabled = false,
}: {
  items: ArchivedApplicantItem[];
  detailLink?: ArchiveDetailLink;
  /** retention_handoff_enabled: the handoff status column only exists while the workflow is on. */
  handoffEnabled?: boolean;
  /** Hides row selection, the disabled Löschen bar and Wiederherstellen (Lohn view without deletion rights). */
  readOnly?: boolean;
}) {
  const ids = items.map((item) => item.applicantId);
  const selection = useRowSelection(ids);
  const headerCheckbox = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (headerCheckbox.current) headerCheckbox.current.indeterminate = selection.someSelected;
  }, [selection.someSelected]);

  return (
    <div className="flex flex-col gap-3">
      {readOnly ? null : <BulkActionBar selectedCount={selection.count} actions={BULK_ACTIONS} describedById="deletion-review-selection" />}
      <div className="relative overflow-x-auto rounded-2xl border border-brand-border bg-white">
      <table className={`w-full ${handoffEnabled ? "min-w-[1000px]" : "min-w-[800px]"} text-left text-sm`} aria-describedby={readOnly ? undefined : "deletion-review-selection"}>
        <thead className="bg-brand-bg-secondary text-xs uppercase tracking-wide text-brand-muted">
          <tr>
            {readOnly ? null : (
              <th scope="col" className="w-10 px-4 py-3">
                <input
                  ref={headerCheckbox}
                  type="checkbox"
                  aria-label="Alle auf dieser Seite auswählen"
                  data-testid="select-all"
                  checked={selection.allSelected}
                  onChange={selection.toggleAll}
                  disabled={items.length === 0}
                  className="size-4 accent-brand-pink"
                />
              </th>
            )}
            <th scope="col" className="px-4 py-3">Name</th>
            <th scope="col" className="px-4 py-3">Standort</th>
            <th scope="col" className="px-4 py-3">Archiviert am</th>
            {handoffEnabled ? <th scope="col" className="px-4 py-3">Übergabestatus</th> : null}
            <th scope="col" className="px-4 py-3">Prüfungen</th>
            <th scope="col" className="px-4 py-3"><span className="sr-only">Aktion</span></th>
          </tr>
        </thead>
        <tbody className="divide-y divide-brand-border">
          {items.map((item) => {
            const name = formatApplicantName(item.firstName, item.lastName);
            return (
              <tr key={item.applicantId} data-record-id={item.applicantId} aria-selected={selection.isSelected(item.applicantId)} className={selection.isSelected(item.applicantId) ? "bg-brand-pink/5" : undefined}>
                {readOnly ? null : (
                  <td className="w-10 px-4 py-3">
                    <input
                      type="checkbox"
                      aria-label={`${name} auswählen`}
                      data-testid="select-row"
                      checked={selection.isSelected(item.applicantId)}
                      onChange={() => selection.toggle(item.applicantId)}
                      className="size-4 accent-brand-pink"
                    />
                  </td>
                )}
                <td className="px-4 py-3 font-medium text-brand-charcoal">
                  <Link href={archiveDetailHref(detailLink, item.applicantId)} className="hover:underline focus-visible:underline">
                    <HighlightedName text={name} />
                  </Link>
                  <span className="block text-xs font-normal text-brand-muted">{item.personalnummer ?? "–"}</span>
                </td>
                <td className="px-4 py-3 text-brand-muted">{item.branch}</td>
                <td className="px-4 py-3 text-brand-muted">
                  {formatGermanDate(item.archivedAt)}
                  <span className="block text-xs">{item.daysArchived === 1 ? "1 Tag im Archiv" : `${item.daysArchived} Tage im Archiv`}</span>
                </td>
                {handoffEnabled ? (
                  <td className="px-4 py-3 text-brand-muted">
                    {describeHandoffStatus(item.handoffStatus)}
                    {item.retentionHandedOffAt ? (
                      <span className="block text-xs">Übergeben {formatGermanDateTime(item.retentionHandedOffAt)}</span>
                    ) : null}
                    <span className="block text-xs">Keine offenen Punkte, keine aktive Sperre</span>
                  </td>
                ) : null}
                <td className="px-4 py-3 text-brand-muted">
                  {item.reviewHistory.length === 0 ? <span>Keine Prüfung erforderlich</span> : null}
                  <ReviewHistory history={item.reviewHistory} />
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
    </div>
  );
}
