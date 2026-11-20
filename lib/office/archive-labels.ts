/** Client-safe labels for the archive lifecycle (no server-only imports). */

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
export function describeArchiveSource(source: "auto_export" | "manual" | null, reason: string | null): string {
  if (source === "auto_export") return "automatisch: keine Office-Aktivität";
  if (source === "manual") return reason ? `manuell: ${reason}` : "manuell";
  return "archiviert";
}
