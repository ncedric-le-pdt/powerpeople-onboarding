// Client-safe types, labels and constants for the manual Belehrungen
// invitations (B2). No server-only imports.

export const BELEHRUNGEN_SEND_MODES = ["off", "preview", "live"] as const;
export type BelehrungenSendMode = (typeof BELEHRUNGEN_SEND_MODES)[number];

export const INVITATION_KINDS = ["initial", "resend", "reminder"] as const;
export type InvitationKind = (typeof INVITATION_KINDS)[number];

export const INVITATION_KIND_LABELS: Record<InvitationKind, string> = {
  initial: "Einladung",
  resend: "Erneuter Versand",
  reminder: "Erinnerung",
};

/** Most employees one bulk submission may contain. */
export const BELEHRUNGEN_BULK_MAX = 50;

export const SEND_MODE_NOTICES: Record<BelehrungenSendMode, string | null> = {
  off: "Der Versand von Belehrungs-Einladungen ist derzeit deaktiviert. Es werden keine E-Mails verschickt.",
  preview:
    "Testmodus: Es werden keine E-Mails verschickt und es entstehen keine gültigen Einladungslinks. Mitarbeiter wechseln nicht zu „Geschickt“.",
  live: null,
};

/** Outcome of one invitation attempt for one employee, as shown in Office. */
export type InvitationOutcome =
  | "sent"
  | "prepared_preview"
  | "sending_disabled"
  | "delivery_failed"
  | "delivery_unknown"
  | "sent_unrecorded"
  | "sent_link_revoked"
  | "already_invited"
  | "not_invited"
  | "not_eligible"
  | "missing_email"
  | "invalid_email"
  | "historical_unconfirmed"
  | "cooldown"
  | "in_flight"
  | "rate_limited"
  | "duplicate_request"
  | "not_found"
  | "error";

export type InvitationOutcomeGroup = "success" | "skipped" | "failed";

export const INVITATION_OUTCOME_GROUP: Record<InvitationOutcome, InvitationOutcomeGroup> = {
  sent: "success",
  prepared_preview: "success",
  sent_unrecorded: "success",
  sent_link_revoked: "success",
  sending_disabled: "skipped",
  already_invited: "skipped",
  not_invited: "skipped",
  not_eligible: "skipped",
  missing_email: "skipped",
  invalid_email: "skipped",
  historical_unconfirmed: "skipped",
  cooldown: "skipped",
  in_flight: "skipped",
  rate_limited: "skipped",
  duplicate_request: "skipped",
  not_found: "skipped",
  delivery_failed: "failed",
  delivery_unknown: "failed",
  error: "failed",
};

export const INVITATION_OUTCOME_LABELS: Record<InvitationOutcome, string> = {
  sent: "Einladung versendet",
  prepared_preview: "Testmodus: vorbereitet, nichts versendet",
  sending_disabled: "Versand deaktiviert",
  delivery_failed: "Versand fehlgeschlagen",
  delivery_unknown: "Zustellung unklar – nicht automatisch wiederholt",
  sent_unrecorded: "Versendet, aber nicht gespeichert – bitte Support informieren",
  sent_link_revoked: "Versendet, Link wurde zwischenzeitlich widerrufen",
  already_invited: "Bereits eingeladen",
  not_invited: "Keine passende Einladung vorhanden",
  not_eligible: "Belehrung bereits begonnen oder abgegeben",
  missing_email: "Keine E-Mail-Adresse",
  invalid_email: "Ungültige E-Mail-Adresse",
  historical_unconfirmed: "Historisch (Papier): Einzeleinladung mit Bestätigung nötig",
  cooldown: "Wartezeit aktiv",
  in_flight: "Versand läuft bereits",
  rate_limited: "Stündliches Limit erreicht",
  duplicate_request: "Bereits übermittelt",
  not_found: "Mitarbeiter nicht gefunden",
  error: "Unerwarteter Fehler",
};

export type InvitationTargetEligibility =
  | "ok"
  | "not_eligible"
  | "already_invited"
  | "missing_email"
  | "invalid_email";

export type InvitationTarget = {
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  personalnummer: string;
  recipientEmail: string | null;
  emailOverridden: boolean;
  eligibility: InvitationTargetEligibility;
  /** First qualifying export before the go-live cutoff: the paper Belehrung was signed already. */
  isHistorical: boolean;
};

export type InvitationEventType =
  | "invitation_prepared"
  | "invitation_sent"
  | "resend_sent"
  | "reminder_sent"
  | "email_corrected"
  | "delivery_failed"
  | "delivery_unknown"
  | "invitation_revoked"
  | "unknown_resolved_delivered"
  | "unknown_resolved_not_delivered";

export const INVITATION_EVENT_LABELS: Record<InvitationEventType, string> = {
  invitation_prepared: "Einladung vorbereitet",
  invitation_sent: "Einladung versendet",
  resend_sent: "Einladung erneut versendet",
  reminder_sent: "Erinnerung versendet",
  email_corrected: "E-Mail-Adresse korrigiert",
  delivery_failed: "Zustellung fehlgeschlagen",
  delivery_unknown: "Zustellung unklar",
  invitation_revoked: "Einladungslink widerrufen",
  unknown_resolved_delivered: "Unklare Zustellung: als zugestellt bestätigt",
  unknown_resolved_not_delivered: "Unklare Zustellung: als nicht zugestellt bestätigt",
};

export type InvitationEvent = {
  eventType: InvitationEventType;
  mode: "preview" | "live";
  createdAt: string;
  actorName: string | null;
  errorCode: string | null;
};

export type InvitationState = {
  cycleStatus: "pending" | "invited" | "in_progress" | "submitted" | null;
  /** The live invitation: 'pending' = delivery not confirmed, 'sent' = provider accepted. */
  invitationStatus: "pending" | "sent" | null;
  invitedAt: string | null;
  originalEmail: string | null;
  invitationEmail: string | null;
  emailOverridden: boolean;
  emailChangedAt: string | null;
  emailChangedByName: string | null;
  sendInFlight: boolean;
  /** Sends with an uncertain delivery outcome that Office has not resolved yet. */
  unknownSends: { sendId: string; kind: InvitationKind; at: string }[];
  events: InvitationEvent[];
};

export function formatCooldown(seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  return minutes <= 1 ? "weniger als einer Minute" : `${minutes} Minuten`;
}
