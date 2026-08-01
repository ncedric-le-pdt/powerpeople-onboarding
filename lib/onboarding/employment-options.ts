// Shared option lists for the Employment step's controlled dropdowns.
// Imported by both the Zod schema (validation) and the form component
// (rendering), so there's exactly one place that defines what's
// allowed. Same pattern as personal-data-options.ts.
//
// Scope is deliberately narrow — exactly the values already defined by
// the approved database enums (current_status_enum,
// employment_type_enum, employment_priority_enum), nothing more.
// Self-employed, pensioner, and any work-wish concept without a
// database column (shifts, weekdays, location, driving licence,
// vehicle, general availability) are explicitly out of scope for this
// ticket.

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

export const CURRENT_STATUS_VALUES = new Set(
  CURRENT_STATUS_OPTIONS.map((option) => option.value),
);
export const EMPLOYMENT_TYPE_VALUES = new Set(
  EMPLOYMENT_TYPE_OPTIONS.map((option) => option.value),
);
export const EMPLOYMENT_PRIORITY_VALUES = new Set(
  EMPLOYMENT_PRIORITY_OPTIONS.map((option) => option.value),
);
