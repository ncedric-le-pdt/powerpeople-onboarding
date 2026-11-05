import { staffDocumentLabel } from "@/lib/onboarding/document-sides";
import {
  GENDER_OPTIONS,
  MARITAL_STATUS_DISPLAY_OPTIONS,
  resolveLegacyGenderValue,
  resolveLegacyMaritalStatusValue,
} from "@/lib/onboarding/personal-data-options";
import {
  CURRENT_EMPLOYMENT_TYPE_OPTIONS,
  CURRENT_STATUS_OPTIONS,
  EMPLOYMENT_PRIORITY_OPTIONS,
  EMPLOYMENT_TYPE_OPTIONS,
  SECONDARY_EMPLOYMENT_TYPE_DISPLAY_OPTIONS,
} from "@/lib/onboarding/employment-options";
import { CURRENT_STATUS_UNSPECIFIED_LABEL } from "@/lib/office/applicant-labels";
import type { OfficeApplicantCurrentStatus } from "@/lib/office/applicants-list-service";
import { INSURANCE_STATUS_OPTIONS, INSURANCE_TYPE_OPTIONS } from "@/lib/onboarding/additional-info-options";
import { DOCUMENT_REQUIREMENT_DEFINITIONS } from "@/lib/onboarding/document-requirements";
import type { OfficeApplicantDocumentStatus } from "@/lib/office/applicant-detail-service";
import type {
  ZvooveDocumentExportStatus,
  ZvooveExportAttemptScope,
  ZvooveExportAttemptStatus,
} from "@/lib/office/zvoove-export-history-service";
import type { ExportErrorCode, ExportFieldName } from "@/lib/zvoove/outbound/errors";
import type { ZvooveErrorCode } from "@/lib/zvoove/errors";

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

/** Shown behind a Nebenbeschäftigung "Ja" that was given for the earlier, broader question. */
export const SECONDARY_EMPLOYMENT_UNCONFIRMED_NOTE = "frühere Fragestellung, nicht bestätigt";

/**
 * The Nebenbeschäftigung answer for staff. The question was reworded from "Sind Sie bereits beschäftigt oder
 * üben Sie eine weitere Nebenbeschäftigung aus?" to "Üben Sie aktuell eine Nebenbeschäftigung aus?". A stored Ja
 * without a confirmation marker was given for the earlier wording and may have meant a main employment only, so
 * it is shown as such - never as a plain, confirmed Ja. Nein and NULL read as before.
 */
export function displaySecondaryEmployment(
  value: boolean | null,
  confirmedAt: string | null,
): string {
  if (value === true && confirmedAt === null) return `Ja (${SECONDARY_EMPLOYMENT_UNCONFIRMED_NOTE})`;
  return displayBoolean(value);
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
    : controlledLabel(resolveLegacyMaritalStatusValue(value), MARITAL_STATUS_DISPLAY_OPTIONS);
}

export function formatEmploymentTypeLabel(value: string | null): string {
  return controlledLabel(value, EMPLOYMENT_TYPE_OPTIONS);
}

export function formatEmploymentPriorityLabel(value: string | null): string {
  return controlledLabel(value, EMPLOYMENT_PRIORITY_OPTIONS);
}

/**
 * Aktueller Status for the Office applicant DETAIL page only (T3): the
 * applicant-facing option labels, so `employed` reads "Hauptbeschäftigung"
 * exactly as the applicant answered it. Deliberately not
 * lib/office/applicant-labels.ts's CURRENT_STATUS_LABELS ("Beschäftigt"),
 * which the Office list filter and the XLSX export keep using unchanged.
 * NULL keeps that map's existing "Noch nicht angegeben".
 */
export function formatDetailCurrentStatusLabel(value: OfficeApplicantCurrentStatus | null): string {
  return value === null ? CURRENT_STATUS_UNSPECIFIED_LABEL : controlledLabel(value, CURRENT_STATUS_OPTIONS);
}

/** Beschäftigungsumfang (Vollzeit/Teilzeit) of a Hauptbeschäftigung — not the legacy preferred_employment_type. */
export function formatCurrentEmploymentTypeLabel(value: string | null): string {
  return controlledLabel(value, CURRENT_EMPLOYMENT_TYPE_OPTIONS);
}

export function formatSecondaryEmploymentTypeLabel(value: string | null): string {
  return controlledLabel(value, SECONDARY_EMPLOYMENT_TYPE_DISPLAY_OPTIONS);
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
export function formatDocumentTypeLabel(documentType: string, side?: "front" | "back" | null): string {
  const label = DOCUMENT_TYPE_LABELS.get(documentType) ?? documentType;
  return staffDocumentLabel(label, side);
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

/** Which kind of Zvoove attempt this was, for the Exportverlauf. */
export function formatZvooveAttemptScopeLabel(scope: ZvooveExportAttemptScope): string {
  return scope === "documents_only" ? "Dokumentenübertragung" : "Bewerberübertragung";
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

// German labels for applicant_zvoove_export_attempts.attempted_fields —
// Record<ExportFieldName, …> so a new export field can't be added
// without a label (tsc fails).
const ZVOOVE_EXPORT_FIELD_LABELS: Record<ExportFieldName, string> = {
  birthDate: "Geburtsdatum",
  birthPlace: "Geburtsort",
  email: "E-Mail",
  iban: "IBAN",
  workPermitDate: "Arbeitserlaubnis gültig bis",
  birthCountryCode: "Geburtsland",
  citizenshipCountryCode: "Staatsangehörigkeit",
  salutation: "Anrede",
  gender: "Geschlecht",
  maritalStatus: "Familienstand",
  "address.phone1": "Telefon",
  "address.zipCode": "PLZ",
  "address.cityName": "Ort",
  "address.countryCode": "Land (Adresse)",
  "address.streetAddress": "Straße und Hausnummer",
};

/** Falls back to the raw stored name for anything outside the current vocabulary (never hidden). */
export function formatZvooveExportFieldLabel(fieldName: string): string {
  return Object.hasOwn(ZVOOVE_EXPORT_FIELD_LABELS, fieldName)
    ? ZVOOVE_EXPORT_FIELD_LABELS[fieldName as ExportFieldName]
    : fieldName;
}

// Readable German explanation for a stored attempt-level error code —
// shown above the raw code, which stays visible as secondary diagnostic
// text. Deliberately more specific than the export button's own result
// messages (lib/office/zvoove-export-service.ts collapses several codes
// into one Office code for the live banner); this is an after-the-fact
// record, not a "what to do now" prompt.
const ZVOOVE_EXPORT_ERROR_EXPLANATIONS: Record<ExportErrorCode, string> = {
  export_not_available: "Für diesen Bewerber war keine zvoove-Übertragung möglich (z. B. keine zvoove-Verknüpfung).",
  applicant_not_exportable: "Der Bewerber war zu diesem Zeitpunkt nicht exportbereit.",
  personalnummer_mismatch: "Die Personalnummer passte nicht zum zvoove-Datensatz.",
  personalnummer_mismatch_after_fallback: "Die Personalnummer passte auch nach erneuter Suche nicht zum zvoove-Datensatz.",
  personalnummer_unverified:
    "Die Personalnummer konnte in zvoove nicht eindeutig bestätigt werden (am Datensatz fehlt sie, und der Name stimmt nicht überein oder ist nicht verfügbar). Bitte Personalnummer und Datensatz in zvoove prüfen und die Verknüpfung korrigieren.",
  personalnummer_name_match_unconfirmed:
    "Der zvoove-Datensatz hat keine Personalnummer; der Name stimmt überein, das reicht für die Übertragung aber nicht. Bitte die Personalnummer in zvoove eintragen oder die Zuordnung ausdrücklich prüfen lassen.",
  zvoove_identity_reconciliation_required: "Der zvoove-Datensatz konnte nicht eindeutig zugeordnet werden.",
  zvoove_read_failed: "Die Daten konnten nicht aus zvoove gelesen werden (z. B. zvoove nicht erreichbar).",
  zvoove_response_incompatible: "Das Antwortformat von zvoove war nicht kompatibel; die Identität konnte nicht geprüft werden.",
  zvoove_link_reconciliation_failed: "Die zvoove-Verknüpfung konnte nicht aktualisiert werden.",
  unsupported_resource_type: "Dieser zvoove-Datensatztyp wird nicht unterstützt.",
  invalid_country_mapping:
    "Ein Land (Adresse, Geburtsland oder Staatsangehörigkeit) kann in zvoove nicht abgebildet werden. Es wurde nichts übertragen.",
  invalid_iban: "Die IBAN ist ungültig. Es wurde nichts übertragen.",
  zvoove_mapping_failed: "Die Daten konnten nicht in das zvoove-Format übernommen werden. Es wurde nichts übertragen.",
  zvoove_validation_failed: "Die Daten entsprachen nicht den Vorgaben von zvoove. Es wurde nichts übertragen.",
  zvoove_write_failed: "Das Schreiben nach zvoove ist fehlgeschlagen. Ob zvoove die Daten übernommen hat, ist unklar.",
  zvoove_verification_failed: "Nach dem Schreiben konnte das Ergebnis nicht aus zvoove zurückgelesen werden.",
  document_reconciliation_incomplete:
    "Der Abgleich eines Dokuments mit zvoove konnte nicht abgeschlossen werden. Es wurde nichts verändert.",
  unexpected_error: "Es ist ein unerwarteter Fehler aufgetreten.",
};

const UNKNOWN_ERROR_EXPLANATION = "Unbekannter Fehler.";

export function formatZvooveExportErrorExplanation(errorCode: string): string {
  return Object.hasOwn(ZVOOVE_EXPORT_ERROR_EXPLANATIONS, errorCode)
    ? ZVOOVE_EXPORT_ERROR_EXPLANATIONS[errorCode as ExportErrorCode]
    : UNKNOWN_ERROR_EXPLANATION;
}

// Readable German explanation for a per-document error code (the Zvoove
// HTTP client's own closed vocabulary), shown next to the raw code.
const ZVOOVE_DOCUMENT_ERROR_EXPLANATIONS: Record<ZvooveErrorCode, string> = {
  configuration_error: "Die zvoove-Anbindung ist unvollständig konfiguriert.",
  unauthorized: "zvoove hat die Anfrage nicht autorisiert.",
  forbidden: "zvoove hat den Zugriff verweigert.",
  not_found: "Der zvoove-Datensatz wurde nicht gefunden.",
  rate_limited: "Zu viele Anfragen an zvoove.",
  timeout: "zvoove hat nicht rechtzeitig geantwortet.",
  network_error: "zvoove war nicht erreichbar.",
  invalid_response: "zvoove hat eine unerwartete Antwort geliefert.",
  server_error: "Serverfehler bei zvoove.",
  unexpected_status: "zvoove hat die Anfrage mit einem unerwarteten Status beantwortet.",
};

export function formatZvooveDocumentErrorExplanation(errorCode: string): string {
  return Object.hasOwn(ZVOOVE_DOCUMENT_ERROR_EXPLANATIONS, errorCode)
    ? ZVOOVE_DOCUMENT_ERROR_EXPLANATIONS[errorCode as ZvooveErrorCode]
    : UNKNOWN_ERROR_EXPLANATION;
}
