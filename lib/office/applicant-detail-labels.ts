import {
  GENDER_OPTIONS,
  MARITAL_STATUS_OPTIONS,
  resolveLegacyGenderValue,
  resolveLegacyMaritalStatusValue,
} from "@/lib/onboarding/personal-data-options";
import {
  EMPLOYMENT_PRIORITY_OPTIONS,
  EMPLOYMENT_TYPE_OPTIONS,
  SECONDARY_EMPLOYMENT_TYPE_OPTIONS,
} from "@/lib/onboarding/employment-options";
import { INSURANCE_STATUS_OPTIONS, INSURANCE_TYPE_OPTIONS } from "@/lib/onboarding/additional-info-options";
import { DOCUMENT_REQUIREMENT_DEFINITIONS } from "@/lib/onboarding/document-requirements";
import type { OfficeApplicantDocumentStatus } from "@/lib/office/applicant-detail-service";
import type {
  ZvooveDocumentExportStatus,
  ZvooveExportAttemptStatus,
} from "@/lib/office/zvoove-export-history-service";

export const NOT_SPECIFIED_LABEL = "Nicht angegeben";

/** null/undefined/whitespace-only → "Nicht angegeben"; otherwise the trimmed value. */
export function displayValue(value: string | null | undefined): string {
  if (value === null || value === undefined) return NOT_SPECIFIED_LABEL;
  const trimmed = value.trim();
  return trimmed === "" ? NOT_SPECIFIED_LABEL : trimmed;
}

/** null → "Nicht angegeben" (not a silent "Nein") — a boolean question with no answer yet is not the same as "no". */
export function displayBoolean(value: boolean | null): string {
  if (value === null) return NOT_SPECIFIED_LABEL;
  return value ? "Ja" : "Nein";
}

type LabelOption = { value: string; label: string };

/**
 * Looks up a stored controlled value in an existing *_OPTIONS array
 * (never a new label map) — same convention as
 * lib/applicants/review-service.ts's own private controlledLabel().
 * A value that exists but isn't in the current option list (legacy or
 * otherwise unknown) is preserved as plain text rather than discarded.
 */
function controlledLabel(value: string | null, options: readonly LabelOption[]): string {
  if (value === null) return NOT_SPECIFIED_LABEL;
  const trimmed = value.trim();
  if (trimmed === "") return NOT_SPECIFIED_LABEL;
  const match = options.find((option) => option.value === trimmed);
  return match ? match.label : trimmed;
}

/** Applies the same legacy-value resolution personal-data/page.tsx and review-service.ts already perform, before the label lookup. */
export function formatGenderLabel(value: string | null): string {
  return value === null ? NOT_SPECIFIED_LABEL : controlledLabel(resolveLegacyGenderValue(value), GENDER_OPTIONS);
}

export function formatMaritalStatusLabel(value: string | null): string {
  return value === null
    ? NOT_SPECIFIED_LABEL
    : controlledLabel(resolveLegacyMaritalStatusValue(value), MARITAL_STATUS_OPTIONS);
}

export function formatEmploymentTypeLabel(value: string | null): string {
  return controlledLabel(value, EMPLOYMENT_TYPE_OPTIONS);
}

export function formatEmploymentPriorityLabel(value: string | null): string {
  return controlledLabel(value, EMPLOYMENT_PRIORITY_OPTIONS);
}

export function formatSecondaryEmploymentTypeLabel(value: string | null): string {
  return controlledLabel(value, SECONDARY_EMPLOYMENT_TYPE_OPTIONS);
}

export function formatInsuranceTypeLabel(value: string | null): string {
  return controlledLabel(value, INSURANCE_TYPE_OPTIONS);
}

export function formatInsuranceStatusLabel(value: string | null): string {
  return controlledLabel(value, INSURANCE_STATUS_OPTIONS);
}

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Converts a YYYY-MM-DD (date-only, no time component) value to German
 * DD.MM.YYYY via deterministic string splitting — no Date object, no
 * timezone involved, so there is no shifting risk. Exact behavior match
 * for lib/applicants/review-service.ts's own private formatGermanDate,
 * recreated here since that one isn't exported. Deliberately distinct
 * from lib/office/applicant-labels.ts's formatGermanDate/
 * formatGermanDateTime (Ticket 5.13.2B), which format real timestamps
 * (last_activity_at, created_at) via Intl.DateTimeFormat and are correct
 * only for those — applying that logic to a bare date-only string here
 * instead would risk exactly the timezone-shift bug this function's
 * string-splitting approach avoids.
 */
export function formatGermanDateOnly(value: string | null): string {
  if (value === null) return NOT_SPECIFIED_LABEL;
  const trimmed = value.trim();
  if (trimmed === "") return NOT_SPECIFIED_LABEL;
  if (!ISO_DATE_PATTERN.test(trimmed)) return trimmed;
  const [year, month, day] = trimmed.split("-");
  return `${day}.${month}.${year}`;
}

const DOCUMENT_TYPE_LABELS = new Map(
  DOCUMENT_REQUIREMENT_DEFINITIONS.map((definition) => [definition.documentType, definition.label]),
);

/** Falls back to the raw document_type for any type not in the current catalog (shouldn't happen, never hidden). */
export function formatDocumentTypeLabel(documentType: string): string {
  return DOCUMENT_TYPE_LABELS.get(documentType) ?? documentType;
}

// Mirrors components/onboarding/document-upload-row.tsx's private
// statusLabel() German wording exactly, for the same document_status_enum
// values — recreated here (not imported; that function isn't exported,
// and belongs to a much larger applicant-facing upload component this
// Office-only, read-only section has no business depending on) so the
// Office documents section speaks the same vocabulary as the
// applicant's own Documents page. 'superseded' is never passed here —
// office_get_applicant_documents already excludes it.
const DOCUMENT_STATUS_LABELS: Record<OfficeApplicantDocumentStatus, string> = {
  pending_upload: "Upload noch nicht bestätigt",
  uploaded: "Hochgeladen",
  verified: "Geprüft",
  rejected: "Abgelehnt",
};

/** null means no active document exists for the requirement yet. */
export function formatDocumentStatusLabel(status: OfficeApplicantDocumentStatus | null): string {
  return status === null ? "Nicht hochgeladen" : DOCUMENT_STATUS_LABELS[status];
}

const ZVOOVE_ATTEMPT_STATUS_LABELS: Record<ZvooveExportAttemptStatus, string> = {
  pending: "Ausstehend",
  success: "Erfolgreich",
  already_current: "Bereits aktuell",
  verification_failed: "Prüfung fehlgeschlagen",
  failed: "Fehlgeschlagen",
  partial_success: "Teilweise erfolgreich",
};

/** already_current is a normal, non-error outcome (nothing changed because Zvoove was already up to date) — never rendered as a failure. */
export function formatZvooveAttemptStatusLabel(status: ZvooveExportAttemptStatus): string {
  return ZVOOVE_ATTEMPT_STATUS_LABELS[status] ?? status;
}

const ZVOOVE_DOCUMENT_EXPORT_STATUS_LABELS: Record<ZvooveDocumentExportStatus, string> = {
  pending: "Ausstehend",
  success: "Erfolgreich",
  failed: "Fehlgeschlagen",
  reconciliation_required: "Abstimmung erforderlich",
};

export function formatZvooveDocumentExportStatusLabel(status: ZvooveDocumentExportStatus): string {
  return ZVOOVE_DOCUMENT_EXPORT_STATUS_LABELS[status] ?? status;
}
