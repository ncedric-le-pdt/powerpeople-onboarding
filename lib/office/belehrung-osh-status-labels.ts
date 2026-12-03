// Client-safe labels for the zvoove OSH export state of one Belehrung training (BEL-P5).

export type OshDisplayStatus =
  | "not_started"
  | "waiting_for_employee"
  | "pending"
  | "in_flight"
  | "exported"
  | "failed"
  | "reconciliation_required"
  | "manually_resolved";

/**
 * `exportStatus` is the ledger status (null = no ledger row yet). While the person is still a zvoove
 * candidate (OSH is employee-only) an unexported training is "waiting for employee creation".
 */
export function deriveOshDisplayStatus(
  exportStatus: "pending" | "in_flight" | "exported" | "failed" | "reconciliation_required" | "manually_resolved" | null,
  zvooveResourceType: "candidate" | "employee" | null,
): OshDisplayStatus {
  if (exportStatus === "exported") return "exported";
  // Closed by an Administrator: shown as such, never as transferred and never as an open problem.
  if (exportStatus === "manually_resolved") return "manually_resolved";
  if (exportStatus === "reconciliation_required") return "reconciliation_required";
  if (exportStatus === "in_flight") return "in_flight";
  if (zvooveResourceType === "candidate") return "waiting_for_employee";
  if (exportStatus === "failed") return "failed";
  if (exportStatus === "pending") return "pending";
  return "not_started";
}

export const OSH_DISPLAY_LABELS: Record<OshDisplayStatus, string> = {
  not_started: "Noch nicht an zvoove übertragen",
  waiting_for_employee: "Wartet auf Mitarbeiter-Anlage in zvoove",
  pending: "Übertragung an zvoove ausstehend",
  in_flight: "Übertragung an zvoove läuft",
  exported: "An zvoove übertragen",
  failed: "Übertragung fehlgeschlagen, wird erneut versucht",
  reconciliation_required: "Manuelle Prüfung in zvoove erforderlich",
  manually_resolved: "Manuell erledigt (nicht an zvoove übertragen)",
};
