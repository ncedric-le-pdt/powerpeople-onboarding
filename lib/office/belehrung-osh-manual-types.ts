// Client-safe types and German labels for the Office manual/batch zvoove OSH controls (Package 3 / PR C).
// No server-only imports: the browser panel and the server service both use these.

export const MANUAL_OSH_MAX = 10;

export type ManualOshState =
  | "eligible"
  | "reconcile"
  | "waiting_for_employee"
  | "blocked_identity"
  | "no_mapping"
  | "identity_unavailable"
  | "exported"
  | "in_flight"
  | "manually_resolved"
  | "not_found";

export type OshBlockReasonCode =
  | "identity_mismatch"
  | "identity_unverified"
  | "identity_name_match_unconfirmed"
  | "identity_unresolvable";

export type ManualOshOutcome =
  | "exported"
  | "adopted"
  | "failed"
  | "reconciliation_required"
  | "reconciled"
  | "unchanged"
  | "deferred_candidate"
  | "blocked_identity"
  | "skipped_no_mapping"
  | "skipped_other"
  | "claimed_elsewhere"
  | "not_eligible"
  | "not_found";

export type ManualOshPreviewRowView = {
  exportId: string;
  state: ManualOshState;
  blockReason: OshBlockReasonCode | null;
  automaticAttemptsExhausted: boolean;
};
export type ManualOshResultRowView = { exportId: string; outcome: ManualOshOutcome; action: "export" | "reconcile" | null; audited: boolean };

export const MANUAL_OSH_STATE_LABELS: Record<ManualOshState, string> = {
  eligible: "Wird übertragen",
  reconcile: "Wird nur mit zvoove abgeglichen (es wird nichts gesendet)",
  waiting_for_employee: "Wartet auf Mitarbeiter-Anlage in zvoove",
  blocked_identity: "Identität nicht bestätigt: wird nicht übertragen",
  no_mapping: "Keine freigegebene zvoove-Zuordnung für diese Belehrung",
  identity_unavailable: "zvoove derzeit nicht erreichbar oder keine Verknüpfung",
  exported: "Bereits übertragen",
  in_flight: "Wird gerade übertragen",
  manually_resolved: "Manuell erledigt: wird nicht übertragen",
  not_found: "Nicht gefunden",
};

export const BLOCK_REASON_LABELS: Record<OshBlockReasonCode, string> = {
  identity_mismatch: "Die Personalnummer in zvoove passt nicht zu diesem Mitarbeiter.",
  identity_unverified: "In zvoove ist keine Personalnummer hinterlegt, die den Mitarbeiter bestätigt.",
  identity_name_match_unconfirmed: "Nur der Name stimmt überein. Das reicht nicht; bitte in zvoove prüfen.",
  identity_unresolvable: "Der Datensatz in zvoove wurde nicht gefunden. Bitte die Verknüpfung prüfen.",
};

export const MANUAL_OSH_OUTCOME_LABELS: Record<ManualOshOutcome, string> = {
  exported: "An zvoove übertragen",
  adopted: "In zvoove bereits vorhanden, übernommen (nichts gesendet)",
  failed: "Fehlgeschlagen, nichts wurde geschrieben",
  reconciliation_required: "Ergebnis unklar: manuelle Prüfung in zvoove erforderlich",
  reconciled: "Abgeglichen: der Eintrag existiert in zvoove",
  unchanged: "Kein eindeutiger Eintrag in zvoove gefunden, weiterhin zu prüfen",
  deferred_candidate: "Wartet auf Mitarbeiter-Anlage in zvoove",
  blocked_identity: "Identität nicht bestätigt: nicht übertragen",
  skipped_no_mapping: "Keine freigegebene Zuordnung: nicht übertragen",
  skipped_other: "Nicht übertragen (zvoove nicht erreichbar oder Verknüpfung fehlt)",
  claimed_elsewhere: "Wird bereits an anderer Stelle bearbeitet",
  not_eligible: "Nicht übertragbar (bereits übertragen oder in Arbeit)",
  not_found: "Nicht gefunden",
};

export const MANUAL_OSH_TRAINING_LABELS = {
  sicherheit: "Sicherheitsbelehrung",
  folgebelehrung: "Folgebelehrung Infektionsschutz",
} as const;
