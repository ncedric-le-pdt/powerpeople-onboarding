// Shared option lists for the Employment step's controlled dropdowns.
// Imported by both the Zod schema (validation) and the form component
// (rendering), so there's exactly one place that defines what's
// allowed. Same pattern as personal-data-options.ts.
//
// Scope is deliberately narrow — exactly the values already defined by
// the approved database enums (current_status_enum,
// employment_type_enum, employment_priority_enum,
// secondary_employment_type_enum), nothing more. Self-employed,
// pensioner, and any work-wish concept without a database column
// (shifts, weekdays, location, driving licence, vehicle, general
// availability) are explicitly out of scope for this ticket.
//
// EMPLOYMENT_TYPE_OPTIONS/EMPLOYMENT_PRIORITY_OPTIONS are no longer
// used by the Employment form or schema as of Ticket 5.11.3 (the
// preferredEmploymentType/employmentPriority questions were removed),
// but stay exported unchanged — Office's applicant-detail-labels.ts still
// reads them to label the legacy preferred_employment_type/
// employment_priority database columns. Applicant Review stopped showing
// those legacy columns in T2.

export type EmploymentOption = {
  value: string;
  label: string;
};

export const CURRENT_STATUS_OPTIONS: EmploymentOption[] = [
  { value: "school_student", label: "Schüler/in" },
  { value: "university_student", label: "Student/in" },
  { value: "apprentice", label: "Auszubildende/r" },
  // "employed" is presented to applicants as Hauptbeschäftigung (T2);
  // the stored enum value is unchanged.
  { value: "employed", label: "Hauptbeschäftigung" },
  { value: "working_student", label: "Werkstudent" },
  { value: "job_seeking", label: "Arbeitssuchend" },
  { value: "other", label: "Sonstiges" },
];

export const EMPLOYMENT_TYPE_OPTIONS: EmploymentOption[] = [
  { value: "full_time", label: "Vollzeit" },
  { value: "part_time", label: "Teilzeit" },
  { value: "minijob", label: "Minijob" },
];

export const EMPLOYMENT_PRIORITY_OPTIONS: EmploymentOption[] = [
  { value: "primary", label: "Hauptbeschäftigung" },
  { value: "secondary", label: "Nebenbeschäftigung" },
];

// Canonical form-level representation for the required secondary-
// employment yes/no question, same "yes"/"no" string stand-in strategy
// already established in additional-info-options.ts's YES_NO_OPTIONS
// (the underlying database column, has_secondary_employment, is a real
// boolean — "yes"/"no" only exist as <option value="..."> stand-ins,
// converted to an actual boolean at the payload boundary in
// toEmploymentPayload). Not imported from additional-info-options.ts —
// this file already duplicates small per-step conventions locally
// rather than cross-importing between step option modules (see
// employment-form.tsx's withUnknownValueFallback for the same
// precedent). Order matches the ticket's specified display order
// (Nein, then Ja).
/**
 * Identifies the revised Nebenbeschäftigung question ("Üben Sie aktuell eine Nebenbeschäftigung aus?").
 * The Employment form sends it with every save; the server action confirms the answer ONLY when it matches
 * exactly. A form rendered before the question was reworded (a stale browser tab) cannot send it, so its
 * Ja is never turned into a confirmed secondary job. Change the value if the question is ever reworded again.
 */
export const SECONDARY_QUESTION_VERSION = "secondary-employment-2026-11-05";

export const HAS_SECONDARY_EMPLOYMENT_OPTIONS: EmploymentOption[] = [
  { value: "no", label: "Nein" },
  { value: "yes", label: "Ja" },
];

// Choices offered for NEW input of "Art der bestehenden Beschäftigung".
// The database enum secondary_employment_type_enum (Ticket 5.11.2) still
// contains "full_time" for historical rows, but Vollzeit is no longer
// offered or accepted for a Nebenbeschäftigung — see
// SECONDARY_EMPLOYMENT_TYPE_DISPLAY_OPTIONS for how it stays readable.
export const SECONDARY_EMPLOYMENT_TYPE_OPTIONS: EmploymentOption[] = [
  { value: "mini_job", label: "Minijob" },
  { value: "short_term", label: "Kurzfristige Beschäftigung" },
  { value: "part_time", label: "Teilzeit" },
  { value: "other", label: "Sonstiges" },
];

// Read-only contexts (Review, Office, Lohn, XLSX) label every value the
// database can hold, including the retired "full_time". Never used for
// input validation.
export const SECONDARY_EMPLOYMENT_TYPE_DISPLAY_OPTIONS: EmploymentOption[] = [
  ...SECONDARY_EMPLOYMENT_TYPE_OPTIONS,
  { value: "full_time", label: "Vollzeit" },
];

// Applicant form only: a stored, no-longer-offered type stays visible but
// must be replaced before the next save (the schema rejects it; it is
// never silently converted).
export function secondaryEmploymentTypeFallbackLabel(value: string): string {
  return value === "full_time"
    ? "Vollzeit (bitte neu auswählen)"
    : `${value} (gespeicherter Wert)`;
}

// T2: Vollzeit/Teilzeit of a Hauptbeschäftigung — matches
// current_employment_type_enum (T1) exactly. Deliberately separate from
// the legacy EMPLOYMENT_TYPE_OPTIONS above (which includes "minijob" and
// labels the frozen preferred_employment_type column).
export const CURRENT_EMPLOYMENT_TYPE_OPTIONS: EmploymentOption[] = [
  { value: "full_time", label: "Vollzeit" },
  { value: "part_time", label: "Teilzeit" },
];

// T2: Ja/Nein stand-ins for the two new boolean questions
// (had_temp_agency_employment_18m, had_short_term_employment_this_year),
// same "yes"/"no" strategy and display order as
// HAS_SECONDARY_EMPLOYMENT_OPTIONS.
export const YES_NO_OPTIONS: EmploymentOption[] = [
  { value: "no", label: "Nein" },
  { value: "yes", label: "Ja" },
];

// Statuses whose current employer is collected (T2).
export const EMPLOYER_STATUSES = new Set(["employed", "working_student"]);

export const CURRENT_STATUS_VALUES = new Set(
  CURRENT_STATUS_OPTIONS.map((option) => option.value),
);
export const EMPLOYMENT_TYPE_VALUES = new Set(
  EMPLOYMENT_TYPE_OPTIONS.map((option) => option.value),
);
export const EMPLOYMENT_PRIORITY_VALUES = new Set(
  EMPLOYMENT_PRIORITY_OPTIONS.map((option) => option.value),
);
export const HAS_SECONDARY_EMPLOYMENT_VALUES = new Set(
  HAS_SECONDARY_EMPLOYMENT_OPTIONS.map((option) => option.value),
);
export const SECONDARY_EMPLOYMENT_TYPE_VALUES = new Set(
  SECONDARY_EMPLOYMENT_TYPE_OPTIONS.map((option) => option.value),
);
export const CURRENT_EMPLOYMENT_TYPE_VALUES = new Set(
  CURRENT_EMPLOYMENT_TYPE_OPTIONS.map((option) => option.value),
);
export const YES_NO_VALUES = new Set(YES_NO_OPTIONS.map((option) => option.value));
