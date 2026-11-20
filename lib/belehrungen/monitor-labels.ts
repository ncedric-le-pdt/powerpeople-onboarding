// Client-safe German labels and actionable explanations for the Belehrungen monitoring tabs.
//
// Wording rule (Einladungen): "angenommen" means the EMAIL PROVIDER accepted the message for sending. It never
// says "zugestellt"/"delivered" — acceptance is not delivery. Only a manual Office confirmation after an unknown
// send is labelled as such.

import type {
  BelehrungInvitationRow,
  BelehrungOshProblemReason,
  BelehrungOshProblemRow,
  BelehrungWaitingReason,
  OshLedgerStatus,
  OshTraining,
} from "@/lib/office/belehrungen-types";

export const TRAINING_LABELS: Record<OshTraining, string> = {
  sicherheit: "Sicherheitsbelehrung",
  folgebelehrung: "Folgebelehrung Infektionsschutz",
};

export const ORIGIN_LABELS: Record<BelehrungInvitationRow["origin"], string> = {
  manual: "Manuell",
  automatic: "Automatisch",
};

export const INVITATION_STATE_LABELS: Record<BelehrungInvitationRow["invitationState"], string> = {
  pending: "Versand nicht abgeschlossen",
  sent: "Gültig, vom E-Mail-Anbieter angenommen",
  failed: "Versand fehlgeschlagen",
  revoked: "Widerrufen (E-Mail-Adresse korrigiert)",
};

const SEND_KIND_LABELS = { initial: "Erstversand", resend: "Erneuter Versand", reminder: "Erinnerung" } as const;

/** Provider send status of the invitation's latest send. */
export function describeProviderSend(row: Pick<BelehrungInvitationRow, "sendKind" | "sendStatus" | "sendResolved">): string {
  if (row.sendStatus === null) return "Kein Versand protokolliert";
  const kind = row.sendKind ? `${SEND_KIND_LABELS[row.sendKind]}: ` : "";
  switch (row.sendStatus) {
    case "claimed":
      return `${kind}Versand läuft`;
    case "sent":
      return row.sendResolved
        ? `${kind}Von Office als zugestellt bestätigt`
        : `${kind}Vom E-Mail-Anbieter angenommen (Zustellung nicht bestätigt)`;
    case "failed":
      return `${kind}Vom E-Mail-Anbieter abgelehnt oder nicht erreichbar`;
    case "unknown":
      return `${kind}Ausgang unklar – bitte Postfach prüfen und im Mitarbeiterprofil klären`;
  }
}

const INVITATION_ERROR_LABELS: Record<string, string> = {
  resolved_not_delivered: "Von Office als nicht zugestellt bestätigt",
  claim_expired: "Versand wurde nicht abgeschlossen (Zeitüberschreitung); Ausgang unklar",
  SEND_THREW: "Beim Versand ist ein Fehler aufgetreten; Ausgang unklar",
  INVALID_INPUT: "Ungültige Versandangaben (z. B. E-Mail-Adresse)",
  INVALID_URL_CONFIG: "Systemkonfiguration unvollständig (Link-Adresse); nichts versendet",
  MISSING_SENDER_CONFIG: "Systemkonfiguration unvollständig (Absender); nichts versendet",
  MISSING_API_KEY_CONFIG: "Systemkonfiguration unvollständig (E-Mail-Dienst); nichts versendet",
};

export function describeInvitationError(code: string | null): string | null {
  if (!code) return null;
  return INVITATION_ERROR_LABELS[code] ?? `Fehlercode: ${code}`;
}

export const WAITING_REASON_LABELS: Record<BelehrungWaitingReason, string> = {
  candidate_not_converted:
    "In zvoove noch als Bewerber geführt – die Übertragung erfolgt, sobald der Mitarbeiter in zvoove angelegt ist.",
  employee_not_resolved:
    "Mitarbeiter-Verknüpfung zu zvoove noch nicht aufgelöst – die Übertragung erfolgt nach der Auflösung.",
};

export const OSH_STATUS_LABELS: Record<OshLedgerStatus, string> = {
  pending: "Ausstehend",
  in_flight: "Übertragung läuft",
  exported: "Übertragen",
  failed: "Fehlgeschlagen",
  reconciliation_required: "Manuelle Prüfung erforderlich",
};

export const OSH_PROBLEM_LABELS: Record<BelehrungOshProblemReason, { title: string; action: string }> = {
  reconciliation_required: {
    title: "Manuelle Prüfung in zvoove erforderlich",
    action:
      "Der Ausgang der Übertragung ist unklar oder zvoove enthält abweichende Einträge. Der Datensatz wird nie automatisch erneut gesendet: Bitte die OSH-Einträge des Mitarbeiters in zvoove prüfen und mit der Systemadministration klären.",
  },
  mapping_missing: {
    title: "Keine OSH-Zuordnung freigegeben",
    action:
      "Für diese Belehrung ist noch keine OSH-Zuordnung zu zvoove freigegeben. Die Freigabe erfolgt durch die Systemadministration; bis dahin wird nichts übertragen.",
  },
  mapping_invalid: {
    title: "OSH-Zuordnung ungültig",
    action:
      "Die hinterlegte OSH-Zuordnung hat keine Freigabe und wird nicht verwendet. Sie muss von der Systemadministration erneut geprüft und freigegeben werden.",
  },
  identity_changed: {
    title: "Mitarbeiter-Identität hat sich geändert",
    action:
      "Die zvoove-Verknüpfung des Mitarbeiters wurde nach dem letzten Versuch geändert. Bitte prüfen, ob die Belehrung zum richtigen Mitarbeiter gehört; der Datensatz wird nicht ohne Prüfung an die neue Verknüpfung übertragen.",
  },
  export_failed: {
    title: "Übertragung fehlgeschlagen",
    action:
      "Die Übertragung ist fehlgeschlagen, ohne dass zvoove etwas gespeichert hat. Sie wird automatisch erneut versucht; bei wiederholtem Fehler bitte die Systemadministration informieren.",
  },
};

const OSH_ERROR_CODE_HINTS: { match: RegExp; text: string }[] = [
  { match: /(^|_)(404)$/, text: "zvoove kennt die gespeicherte Mitarbeiter-ID nicht – Identität des Mitarbeiters in zvoove prüfen." },
  { match: /(^|_)(401|403)$/, text: "Zugriff auf zvoove abgelehnt – Zugangsdaten bzw. Berechtigung prüfen." },
  { match: /(^|_)429$/, text: "zvoove hat die Anfrage wegen Überlastung abgewiesen – wird erneut versucht." },
  { match: /^duplicate_remote_records$/, text: "In zvoove existieren mehrere identische Einträge." },
  { match: /^conflicting_remote_record$/, text: "In zvoove existiert ein Eintrag mit gleichem Beginn, aber anderem Ende." },
  { match: /^ambiguous_write$/, text: "Der Schreibvorgang konnte nicht eindeutig bestätigt werden." },
  { match: /^unexpected_post_response$/, text: "zvoove hat die Anlage nicht eindeutig bestätigt." },
  { match: /^stale_claim$/, text: "Die Übertragung wurde unterbrochen, bevor ihr Ergebnis gespeichert wurde." },
];

/** Extra detail derived from the stored (closed) error code; null when there is nothing to add. */
export function describeOshErrorCode(code: string | null): string | null {
  if (!code) return null;
  const hint = OSH_ERROR_CODE_HINTS.find((h) => h.match.test(code));
  return hint ? hint.text : null;
}

/** True when the blocking reason or error code points at the employee's identity in zvoove. */
export function isIdentityRelated(row: Pick<BelehrungOshProblemRow, "reason" | "errorCode" | "identityMismatch">): boolean {
  return row.reason === "identity_changed" || row.identityMismatch || (row.errorCode !== null && /(^|_)404$/.test(row.errorCode));
}
