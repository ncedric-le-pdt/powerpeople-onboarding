import { OpenIssuesList, ReviewHistory } from "@/components/office/archive-issue-cells";
import { formatGermanDate, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { ArchivedApplicantItem } from "@/lib/office/archive-service";
import {
  describeArchiveSource,
  describeHandoffStatus,
  describeLifecycleStage,
  describeRemainingArchive,
  describeRetentionStatus,
  describeReviewStatus,
} from "@/lib/office/archive-labels";

/**
 * Lifecycle facts an archived applicant is judged by in the Lohn cross-check: where the person is (Archiv,
 * Aufbewahrung, Löschprüfung), why and since when, what is still open, retention holds and the recorded
 * review history. Read-only; the values are exactly the ones the Archiv tables show.
 */
export function LohnArchiveLifecycleSection({ item }: { item: ArchivedApplicantItem }) {
  const remaining = describeRemainingArchive(item.lifecycleStage, item.remainingArchiveDays);
  return (
    <section
      className="flex flex-col gap-4 rounded-xl border border-brand-border bg-white p-4 sm:p-5"
      aria-labelledby="lohn-archive-lifecycle"
      data-testid="lohn-archive-lifecycle"
    >
      <div>
        <h2 id="lohn-archive-lifecycle" className="text-base font-semibold text-brand-charcoal">
          Archivstatus
        </h2>
        <p className="mt-1 text-sm text-brand-charcoal">
          <strong data-testid="lifecycle-location">{describeLifecycleStage(item.lifecycleStage)}</strong>
          {" · "}Archiviert seit {formatGermanDateTime(item.archivedAt)} (
          {describeArchiveSource(item.archiveSource, item.archiveReason)})
        </p>
      </div>
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-brand-muted">Tage im Archiv</dt>
          <dd className="text-brand-charcoal">{item.daysArchived}</dd>
        </div>
        <div>
          <dt className="text-brand-muted">Inaktivität</dt>
          <dd className="text-brand-charcoal">
            {Math.floor(item.inactivityDays)} Tage
            {item.creditedArchiveDays > 0 ? ` · ${Math.floor(item.creditedArchiveDays)} Tage angerechnet` : ""}
            {remaining ? ` · ${remaining}` : ""}
          </dd>
        </div>
        <div>
          <dt className="text-brand-muted">Aufbewahrung</dt>
          <dd className="text-brand-charcoal">
            {describeRetentionStatus(item.retentionStatus)}
            <span className="block text-xs text-brand-muted">Prüfung ab {formatGermanDate(item.retentionReviewDueAt)}</span>
          </dd>
        </div>
        <div>
          <dt className="text-brand-muted">Übergabe</dt>
          <dd className="text-brand-charcoal">
            {describeHandoffStatus(item.handoffStatus)}
            {item.retentionHandedOffAt ? (
              <span className="block text-xs text-brand-muted">Übergeben {formatGermanDateTime(item.retentionHandedOffAt)}</span>
            ) : null}
          </dd>
        </div>
        <div>
          <dt className="text-brand-muted">Aktive Sperren</dt>
          <dd className="text-brand-charcoal">{item.activeHolds === 0 ? "Keine" : item.activeHolds}</dd>
        </div>
        <div>
          <dt className="text-brand-muted">Export</dt>
          <dd className="text-brand-charcoal">
            {item.exported ? `Exportiert · ${formatGermanDateTime(item.exportedAt)}` : "Nicht exportiert"}
            {item.personalnummer ? <span className="block text-xs text-brand-muted">Personalnummer {item.personalnummer}</span> : null}
          </dd>
        </div>
        {item.reactivationCount > 0 ? (
          <div>
            <dt className="text-brand-muted">Frühere Reaktivierungen</dt>
            <dd className="text-brand-charcoal">{item.reactivationCount}</dd>
          </div>
        ) : null}
      </dl>
      <div>
        <h3 className="text-sm font-semibold text-brand-charcoal">Offene Unterlagen und Anfragen</h3>
        <div className="mt-1">
          <OpenIssuesList issues={item.openIssues} />
        </div>
        {item.reviewStatus !== "none" ? (
          <p className="mt-1 text-xs font-medium text-brand-muted">{describeReviewStatus(item.reviewStatus)}</p>
        ) : null}
        <ReviewHistory history={item.reviewHistory} />
      </div>
    </section>
  );
}
