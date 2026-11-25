import { InfoIcon, InfoTooltip } from "@/components/ui/info-tooltip";
import { formatGermanDate, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { ArchivedApplicantItem } from "@/lib/office/archive-service";
import { RETENTION_HEADER_TOOLTIP, describeArchiveDateDetails, describeRetentionStatus } from "@/lib/office/archive-labels";

/**
 * "Archiviert am": only the date and time in the cell; days in the archive, credited inactivity, remaining
 * archive days and the archiving reason are in the tooltip (hover, focus or tap). Shared by Office and Lohn.
 */
export function ArchiveDateCell({ item }: { item: ArchivedApplicantItem }) {
  const date = formatGermanDateTime(item.archivedAt);
  const lines = describeArchiveDateDetails(item);
  return (
    <InfoTooltip
      label={`${date}, Details zur Archivierung`}
      className="whitespace-nowrap underline decoration-dotted decoration-brand-muted/60 underline-offset-4"
      content={
        <ul className="flex flex-col gap-0.5" data-testid="archive-date-details">
          {lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      }
    >
      {date}
    </InfoTooltip>
  );
}

/** Heading of the Aufbewahrung column: the general 30-day rule once, as a tooltip. */
export function AufbewahrungHeader() {
  return (
    <span className="inline-flex items-center gap-1">
      Aufbewahrung
      <InfoTooltip label="Hinweis zur Aufbewahrung" content={RETENTION_HEADER_TOOLTIP} className="inline-flex text-brand-muted hover:text-brand-charcoal">
        <InfoIcon />
      </InfoTooltip>
    </span>
  );
}

/**
 * Aufbewahrung of one row: this person's archive date and the review date exactly as the backend calculated
 * it (credited inactivity already shortens the period, so it is not archive date + 30 days). A status other
 * than the plain waiting state (due, handed off, hold, export open) is still named.
 */
export function AufbewahrungCell({ item }: { item: ArchivedApplicantItem }) {
  return (
    <>
      <span data-testid="aufbewahrung-dates">
        Aktuelle Archivierung seit {formatGermanDate(item.archivedAt)} · Prüfung ab {formatGermanDate(item.retentionReviewDueAt)}
      </span>
      {item.retentionStatus !== "archived_waiting" ? (
        <span className="block text-xs">{describeRetentionStatus(item.retentionStatus)}</span>
      ) : null}
    </>
  );
}
