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
// but stay exported unchanged — review-service.ts's buildEmploymentSection
// still reads them to label the legacy preferred_employment_type/
// employment_priority database columns, which continue to display in
// Review until a future ticket addresses Review itself.

export type EmploymentOption = {
  value: string;
  label: string;
};

export const CURRENT_STATUS_OPTIONS: EmploymentOption[] = [
  { value: "school_student", label: "Schüler/in" },
  { value: "university_student", label: "Student/in" },
  { value: "apprentice", label: "Auszubildende/r" },
  { value: "employed", label: "Beschäftigt" },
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
export const HAS_SECONDARY_EMPLOYMENT_OPTIONS: EmploymentOption[] = [
  { value: "no", label: "Nein" },
  { value: "yes", label: "Ja" },
];

// Matches the five values of the secondary_employment_type_enum
// database enum (Ticket 5.11.2) exactly.
export const SECONDARY_EMPLOYMENT_TYPE_OPTIONS: EmploymentOption[] = [
  { value: "mini_job", label: "Minijob" },
  { value: "short_term", label: "Kurzfristige Beschäftigung" },
  { value: "part_time", label: "Teilzeit" },
  { value: "full_time", label: "Vollzeit" },
  { value: "other", label: "Sonstiges" },
];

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
