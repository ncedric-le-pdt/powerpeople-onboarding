/** Client-safe labels for the archive lifecycle (no server-only imports). */

const STAGE_LABELS: Record<string, string> = { archive: "Archiv", retention: "Aufbewahrung", deletion_review: "Löschprüfung" };

/** Name of the canonical lifecycle location (Archiv, Aufbewahrung, Löschprüfung). */
export function describeLifecycleStage(stage: string | null | undefined): string {
  return stage ? (STAGE_LABELS[stage] ?? "Archiv") : "Bewerber:innen";
}

/** Archive time left, e.g. "noch 15 Tage im Archiv"; past the archive period nothing is counted. */
export function describeRemainingArchive(stage: string, remainingDays: number): string | null {
  if (stage !== "archive") return null;
  const whole = Math.ceil(remainingDays);
  return whole === 1 ? "noch 1 Tag im Archiv" : `noch ${whole} Tage im Archiv`;
}

const RETENTION_LABELS: Record<string, string> = {
  archived_waiting: "Archiviert – Aufbewahrungsprüfung nach 30 Tagen",
  due: "Aufbewahrungsprüfung fällig",
  handed_off: "Zur Aufbewahrungsprüfung übergeben",
  blocked_hold: "Aufbewahrungssperre aktiv",
  blocked_export: "Export noch offen – Prüfung zurückgestellt",
};

export function describeRetentionStatus(status: string): string {
  return RETENTION_LABELS[status] ?? "Archiviert";
}

/** Why the record is archived: automatically after Office inactivity, or manually with the reason Office gave. */
export function describeArchiveSource(source: "auto_export" | "manual" | "auto_outcome" | null, reason: string | null): string {
  if (source === "auto_export") return "automatisch: keine Office-Aktivität";
  if (source === "auto_outcome") return "automatisch: Nicht angetreten / Manuell erledigt";
  if (source === "manual") return reason ? `manuell: ${reason}` : "manuell";
  return "archiviert";
}

const REVIEW_STATUS_LABELS: Record<string, string> = {
  open: "Prüfung offen",
  resolved: "Prüfung abgeschlossen",
  closed_by_restore: "Durch Wiederherstellung beendet",
  none: "Keine Prüfung",
};

export function describeReviewStatus(status: string): string {
  return REVIEW_STATUS_LABELS[status] ?? REVIEW_STATUS_LABELS.none;
}

const ISSUE_REASON_LABELS: Record<string, string> = {
  missing: "fehlt",
  requested: "angefordert, noch nicht eingegangen",
  rejected_by_office: "von Office abgelehnt, Ersatz fehlt",
  rejected_by_lohn: "von Lohn abgelehnt, Ersatz fehlt",
  review: "hochgeladen, Prüfung offen",
  answered_unresolved: "beantwortet, Office-Aktion offen",
  awaiting_applicant: "wartet auf Antwort der Person",
};

/** One unresolved item as text: "<document> – <why>" or the answered information request. */
export function describeOpenIssue(
  issue: { source: "document" | "information_request"; documentType: string | null; reason: string },
  documentLabel: (documentType: string) => string,
): string {
  const reason = ISSUE_REASON_LABELS[issue.reason] ?? issue.reason;
  if (issue.source === "information_request") return `Informationsanfrage ${reason}`;
  return `${issue.documentType ? documentLabel(issue.documentType) : "Dokument"} ${reason}`;
}

const HANDOFF_STATUS_LABELS: Record<string, string> = {
  ready_for_review: "Bereit zur Löschprüfung",
  blocked_hold: "Gesperrt (Sperre aktiv)",
  blocked_export: "Zurückgestellt (Export offen)",
};

/** Status of the retention handoff. "Bereit zur Löschprüfung" is review material, never a deletion release. */
export function describeHandoffStatus(status: string | null): string {
  return status ? (HANDOFF_STATUS_LABELS[status] ?? status) : "Noch nicht übergeben";
}

/** Tooltip of the Aufbewahrung column heading (the general rule, shown once instead of in every row). */
export const RETENTION_HEADER_TOOLTIP = "Archiviert – Aufbewahrungsprüfung nach 30 Tagen";

/** "1 Tag im Archiv" / "N Tage im Archiv". */
export function describeDaysArchived(days: number): string {
  return days === 1 ? "1 Tag im Archiv" : `${days} Tage im Archiv`;
}

/**
 * The explanation behind an archive date, one line each: days already in the archive, inactivity days credited,
 * days left in the archive, why it was archived and earlier reactivations. Pure formatting of values the backend
 * already calculated; nothing is recomputed here.
 */
export function describeArchiveDateDetails(item: {
  daysArchived: number;
  creditedArchiveDays: number;
  lifecycleStage: string;
  remainingArchiveDays: number;
  archiveSource: "auto_export" | "manual" | "auto_outcome" | null;
  archiveReason: string | null;
  reactivationCount: number;
}): string[] {
  const lines = [describeDaysArchived(item.daysArchived)];
  if (item.creditedArchiveDays > 0) lines.push(`${Math.floor(item.creditedArchiveDays)} Tage Inaktivität angerechnet`);
  const remaining = describeRemainingArchive(item.lifecycleStage, item.remainingArchiveDays);
  if (remaining) lines.push(remaining);
  lines.push(describeArchiveSource(item.archiveSource, item.archiveReason));
  if (item.reactivationCount > 0) {
    lines.push(item.reactivationCount === 1 ? "1× zuvor reaktiviert" : `${item.reactivationCount}× zuvor reaktiviert`);
  }
  return lines;
}
