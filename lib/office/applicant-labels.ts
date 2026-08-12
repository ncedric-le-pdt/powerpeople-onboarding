import type {
  OfficeApplicantCurrentStatus,
  OfficeApplicantStatus,
} from "@/lib/office/applicants-list-service";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";
import type { OfficeAttentionReason } from "@/lib/office/dashboard-service";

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
  submitted: "Eingereicht",
  in_review: "In Prüfung",
  clarification_required: "Rückfrage erforderlich",
  applicant_corrected: "Bewerber korrigiert",
  approved: "Freigegeben",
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

/** Compact "40 % · Schritt 3" — never invents units the backend doesn't already express as plain numbers. */
export function formatProgress(progressPercentage: number, currentStep: number): string {
  return `${progressPercentage} % · Schritt ${currentStep}`;
}
