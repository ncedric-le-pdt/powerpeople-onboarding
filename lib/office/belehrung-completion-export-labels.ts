// Client-safe labels for the zvoove transfer state of the Belehrungsnachweis PDF (BEL-CX). Closed vocabularies in,
// German text out: no Personalnummer, storage path or raw zvoove response can reach the Office interface through
// here. Independent of the OSH date transfer labels: the two transfers fail and recover separately.

export type CompletionExportLedgerStatus =
  | "pending"
  | "in_flight"
  | "exported"
  | "blocked_employee"
  | "blocked_identity"
  | "failed"
  | "reconciliation_required"
  | "manually_resolved";

export const COMPLETION_EXPORT_STATUS_LABELS: Record<CompletionExportLedgerStatus, string> = {
  pending: "Ausstehend",
  in_flight: "Wird übertragen",
  exported: "Erfolgreich übertragen",
  blocked_employee: "Nicht übertragen – Mitarbeiter:in",
  blocked_identity: "Identitätsprüfung fehlgeschlagen",
  failed: "Übertragung fehlgeschlagen",
  reconciliation_required: "Übertragung fehlgeschlagen",
  manually_resolved: "Manuell erledigt (nicht übertragen)",
};

export const COMPLETION_EXPORT_EMPLOYEE_MESSAGE =
  "Belehrungsnachweis konnte nicht an zvoove übertragen werden. Die Person wird bereits als Mitarbeiter:in geführt. Der automatische Export unterstützt derzeit nur Bewerber:innen.";

const BLOCK_REASON_TEXT: Record<string, string> = {
  employee_converted: COMPLETION_EXPORT_EMPLOYEE_MESSAGE,
  identity_mismatch: "Die Personalnummer in zvoove stimmt nicht mit dem Nachweis überein.",
  identity_unverified: "Die Person konnte in zvoove nicht eindeutig bestätigt werden.",
  identity_name_match_unconfirmed: "Nur der Name stimmt überein. Eine Bestätigung durch das Büro ist erforderlich.",
  identity_unresolvable: "Der Datensatz in zvoove wurde unter der gespeicherten Nummer nicht gefunden.",
  identity_not_recorded: "Für diesen Nachweis ist keine Personenzuordnung gespeichert.",
  identity_transition_evidence_required:
    "Die Personalnummer hat sich seit der Erstellung geändert. Eine Freigabe durch das Büro ist erforderlich.",
  identity_no_link: "Es ist keine zvoove-Verknüpfung vorhanden.",
  identity_check_failed: "Die Identitätsprüfung konnte nicht abgeschlossen werden.",
};

const ERROR_CODE_TEXT: Record<string, string> = {
  zvoove_read_failed: "zvoove war nicht erreichbar oder hat unerwartet geantwortet.",
  presence_unknown: "Der Abgleich mit bereits vorhandenen Dateien in zvoove war nicht möglich.",
  source_unreadable: "Der Nachweis konnte nicht aus dem Speicher gelesen werden.",
  document_not_ready: "Der Nachweis ist noch nicht bereit.",
  document_changed: "Der gespeicherte Nachweis stimmt nicht mehr mit der Prüfsumme überein.",
  link_unavailable: "Die zvoove-Verknüpfung konnte nicht gelesen werden.",
  link_not_ready: "Die Person ist in zvoove noch nicht zugeordnet.",
  identity_check_unavailable: "Die Identitätsprüfung war vorübergehend nicht verfügbar.",
  not_found_remote: "Ob die Datei in zvoove angekommen ist, konnte nicht bestätigt werden.",
  uncertain: "Das Ergebnis der Übertragung ist unsicher.",
  stale_claim: "Die Übertragung wurde unterbrochen.",
};

export type CompletionExportViewInput = {
  status: CompletionExportLedgerStatus;
  blockReason: string | null;
  lastErrorCode: string | null;
};

/** Short reason line for the Office card, or null when there is nothing to explain. */
export function completionExportDetail(view: CompletionExportViewInput): string | null {
  switch (view.status) {
    case "blocked_employee":
    case "blocked_identity":
      return (view.blockReason && BLOCK_REASON_TEXT[view.blockReason]) || "Die Identität konnte nicht bestätigt werden.";
    case "reconciliation_required":
      return "Das Ergebnis ist unsicher. Eine Prüfung in zvoove ist erforderlich; es wird nichts erneut gesendet.";
    case "failed":
      return (view.lastErrorCode && ERROR_CODE_TEXT[view.lastErrorCode]) || "Technischer Fehler bei der Übertragung.";
    case "pending":
      return view.lastErrorCode && ERROR_CODE_TEXT[view.lastErrorCode] ? ERROR_CODE_TEXT[view.lastErrorCode] : null;
    case "manually_resolved":
      return "Von der Administration als erledigt markiert. Der Nachweis wurde nicht an zvoove übertragen.";
    default:
      return null;
  }
}
