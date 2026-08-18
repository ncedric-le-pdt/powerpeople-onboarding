// Shared option lists for the "Weitere Angaben" step's controlled
// dropdowns. Imported by both the Zod schema (validation) and the form
// component (rendering), so there's exactly one place that defines
// what's allowed. Same pattern as employment-options.ts.

export type AdditionalInfoOption = {
  value: string;
  label: string;
};

// Matches insurance_type_enum exactly (Ticket 5.11.6A): 'gesetzlich' or
// 'privat'. Replaces the old health_insurance_type_enum
// ('statutory'/'private'), which could not represent
// familienversichert at all — see INSURANCE_STATUS_OPTIONS below for
// that question instead.
export const INSURANCE_TYPE_OPTIONS: AdditionalInfoOption[] = [
  { value: "gesetzlich", label: "Gesetzlich versichert" },
  { value: "privat", label: "Privat versichert" },
];

export const INSURANCE_TYPE_VALUES = new Set(
  INSURANCE_TYPE_OPTIONS.map((option) => option.value),
);

// Matches insurance_status_enum exactly: 'self' or 'family'.
// Independent of insurance_type — both a gesetzlich and a privat
// applicant can be either selbst versichert or familienversichert.
export const INSURANCE_STATUS_OPTIONS: AdditionalInfoOption[] = [
  { value: "self", label: "Selbst versichert" },
  { value: "family", label: "Familienversichert" },
];

export const INSURANCE_STATUS_VALUES = new Set(
  INSURANCE_STATUS_OPTIONS.map((option) => option.value),
);

// YES_NO_OPTIONS/YES_NO_VALUES (the old hasResidencePermit/
// hasWorkPermit yes/no question options) removed — the UX refinement
// ticket replaced both with direct date + document-upload fields, and
// nothing else in the project used this pair.
