// Client-safe labels for the zvoove Personalakte upload state of the Belehrungsnachweis (BEL-P9). Independent of
// the OSH date export labels: the two transfers fail and recover separately.

export type PeLedgerStatus = "pending" | "in_flight" | "exported" | "failed" | "reconciliation_required";

export type PeDisplayStatus =
  | "not_queued"
  | "waiting_for_employee"
  | "pending"
  | "blocked_identity"
  | "blocked_transition"
  | "blocked_document"
  | "in_flight"
  | "exported"
  | "failed"
  | "reconciliation_required";

/**
 * `ledgerStatus` null = no ledger row (document finalized before the go-live cutoff, or not yet queued).
 * While the person is still a zvoove candidate (the file store upload is employee-only) an unexported
 * document is "waiting for employee creation".
 */
export function derivePeDisplayStatus(
  ledgerStatus: PeLedgerStatus | null,
  blockReason: string | null,
  zvooveResourceType: "candidate" | "employee" | null,
): PeDisplayStatus {
  if (ledgerStatus === null) return "not_queued";
  if (ledgerStatus === "exported") return "exported";
  if (ledgerStatus === "reconciliation_required") return "reconciliation_required";
  if (ledgerStatus === "in_flight") return "in_flight";
  if (zvooveResourceType === "candidate") return "waiting_for_employee";
  if (ledgerStatus === "failed") return "failed";
  if (blockReason === "identity_transition_evidence_required") return "blocked_transition";
  if (
    blockReason === "identity_mismatch" ||
    blockReason === "identity_unverified" ||
    blockReason === "identity_name_match_unconfirmed" ||
    blockReason === "identity_unresolvable" ||
    blockReason === "identity_not_matching" || blockReason === "identity_not_recorded" || blockReason === "identity_unavailable" || blockReason === "employee_unresolved") {
    return "blocked_identity";
  }
  if (blockReason === "document_unreadable" || blockReason === "file_too_large") return "blocked_document";
  return "pending";
}

export const PE_DISPLAY_LABELS: Record<PeDisplayStatus, string> = {
  not_queued: "Wird nicht automatisch in die Personalakte übertragen",
  waiting_for_employee: "Wartet auf Mitarbeiter-Anlage in zvoove",
  pending: "Übertragung in die Personalakte ausstehend",
  blocked_identity: "Zuordnung zur Person in zvoove nicht bestätigt, Übertragung angehalten",
  blocked_transition: "Personalnummer hat sich geändert, Freigabe durch das Büro erforderlich",
  blocked_document: "Nachweis kann derzeit nicht übertragen werden",
  in_flight: "Übertragung in die Personalakte läuft",
  exported: "In die Personalakte in zvoove übertragen",
  failed: "Übertragung fehlgeschlagen, wird erneut versucht",
  reconciliation_required: "Manuelle Prüfung in zvoove erforderlich",
};
