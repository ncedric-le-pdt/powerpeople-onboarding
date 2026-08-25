import type {
  OfficeApplicantCurrentStatus,
  OfficeApplicantStatus,
} from "@/lib/office/applicants-list-service";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";
import type { OfficeAttentionReason } from "@/lib/office/dashboard-service";
import type {
  OfficeDocumentReminderStatus,
  OfficeDocumentReminderType,
} from "@/lib/office/document-reminder-service";

// Central label maps — the only place a raw enum value from
// office_list_applicants is translated into German display text. No
// component reads/renders an OfficeApplicantStatus/OfficeApplicantCurrentStatus
// value directly; everything goes through these functions.

export const APPLICANT_STATUS_LABELS: Record<OfficeApplicantStatus, string> = {
  in_progress: "In Bearbeitung",
  submitted: "Eingereicht",
  completed: "Abgeschlossen",
  archived: "Archiviert",
};

export const CURRENT_STATUS_LABELS: Record<OfficeApplicantCurrentStatus, string> = {
  school_student: "Schüler/in",
  university_student: "Student/in",
  apprentice: "Auszubildende/r",
  employed: "Beschäftigt",
  job_seeking: "Arbeitssuchend",
  other: "Sonstiges",
};

export const CURRENT_STATUS_UNSPECIFIED_LABEL = "Noch nicht angegeben";

export const OFFICE_WORKFLOW_STATUS_LABELS: Record<OfficeWorkflowStatus, string> = {
  new: "Neu",
  missing_info_requested: "In Nachreichung",
  supplied: "Nachgereicht",
  export_ready: "Exportbereit",
};

/** null means no Office review workflow has started yet (the applicant is still 'in_progress') — not an error. */
export const OFFICE_WORKFLOW_NOT_STARTED_LABEL = "–";

export function formatApplicantStatusLabel(status: OfficeApplicantStatus): string {
  return APPLICANT_STATUS_LABELS[status];
}

/** null means the applicant hasn't reached Employment yet — not an error. */
export function formatCurrentStatusLabel(currentStatus: OfficeApplicantCurrentStatus | null): string {
  return currentStatus === null ? CURRENT_STATUS_UNSPECIFIED_LABEL : CURRENT_STATUS_LABELS[currentStatus];
}

/** null means no Office review workflow has started yet — not an error. */
export function formatWorkflowStatusLabel(status: OfficeWorkflowStatus | null): string {
  return status === null ? OFFICE_WORKFLOW_NOT_STARTED_LABEL : OFFICE_WORKFLOW_STATUS_LABELS[status];
}

/**
 * Dashboard "Benötigt Aufmerksamkeit" reason labels (Ticket 5.13.5).
 * Three of the four reasons are exactly the corresponding workflow
 * status — reusing OFFICE_WORKFLOW_STATUS_LABELS instead of a second,
 * near-duplicate set of German strings. Only 'document_rejected' has no
 * workflow-status counterpart (it's a document-domain fact, not a
 * workflow state) and gets its own label.
 */
export function formatAttentionReasonLabel(reason: OfficeAttentionReason): string {
  if (reason === "document_rejected") {
    return "Dokument abgelehnt";
  }
  return OFFICE_WORKFLOW_STATUS_LABELS[reason];
}

/** Both null (no name saved yet) and empty/whitespace-only names fall back to "–". */
export function formatApplicantName(firstName: string | null, lastName: string | null): string {
  const parts = [firstName, lastName]
    .map((part) => part?.trim())
    .filter((part): part is string => !!part);
  return parts.length > 0 ? parts.join(" ") : "–";
}

// Pinned to Europe/Berlin rather than the server's local timezone —
// this is a German-only operational tool, and a pinned zone keeps
// rendered dates identical regardless of where the Node process
// happens to run (local dev, CI, production).
const GERMAN_DATE_TIME_FORMATTER = new Intl.DateTimeFormat("de-DE", {
  timeZone: "Europe/Berlin",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

const GERMAN_DATE_FORMATTER = new Intl.DateTimeFormat("de-DE", {
  timeZone: "Europe/Berlin",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
});

/** null (never active) and unparseable values both fall back to "–". */
export function formatGermanDateTime(iso: string | null): string {
  if (iso === null) return "–";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "–" : GERMAN_DATE_TIME_FORMATTER.format(date);
}

/** created_at is NOT NULL in the database, but an unparseable value still falls back to "–" rather than throwing. */
export function formatGermanDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "–" : GERMAN_DATE_FORMATTER.format(date);
}

// Reminder & Missing Documents Workflow: labels for the per-applicant
// Kommunikationsverlauf dialog and its global, cross-applicant
// counterpart (/office/communication-history) — both render the exact
// same underlying entries, so both share these label functions rather
// than each defining their own copy.

export const DOCUMENT_REMINDER_TYPE_LABELS: Record<OfficeDocumentReminderType, string> = {
  automatic_reminder: "Automatische Erinnerung",
  office_missing_documents_request: "Nachreichung",
};

export const DOCUMENT_REMINDER_STATUS_LABELS: Record<OfficeDocumentReminderStatus, string> = {
  claimed: "Wird gesendet…",
  sent: "Gesendet",
  failed: "Fehlgeschlagen",
};

/** office_get_applicant_document_reminders/office_list_document_reminder_history already resolve sent_by to a name server-side — this is only reached for a manual reminder whose office account no longer resolves to one (e.g. a deleted auth.users row), never a raw id to fall back to. */
export const DOCUMENT_REMINDER_UNKNOWN_SENDER_LABEL = "Unbekannt";

export function formatDocumentReminderTypeLabel(type: OfficeDocumentReminderType): string {
  return DOCUMENT_REMINDER_TYPE_LABELS[type];
}

export function formatDocumentReminderStatusLabel(status: OfficeDocumentReminderStatus): string {
  return DOCUMENT_REMINDER_STATUS_LABELS[status];
}

/** "Automatisch" for the scheduled 48h job, otherwise the office user's name (or the unknown-sender fallback) — the two literal values this ticket's own requirement asks the global view to distinguish. */
export function formatDocumentReminderTriggeredBy(
  reminderType: OfficeDocumentReminderType,
  sentByName: string | null,
): string {
  if (reminderType === "automatic_reminder") {
    return "Automatisch";
  }
  return sentByName ?? DOCUMENT_REMINDER_UNKNOWN_SENDER_LABEL;
}
