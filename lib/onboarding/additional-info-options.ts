// Shared option lists for the "Weitere Angaben" step's controlled
// dropdowns. Imported by both the Zod schema (validation) and the form
// component (rendering), so there's exactly one place that defines
// what's allowed. Same pattern as employment-options.ts.

export type AdditionalInfoOption = {
  value: string;
  label: string;
};

// Scope is deliberately narrow — exactly the two values already defined
// by the approved health_insurance_type_enum, nothing more.
//
// Current model limitation (see Ticket 5.7's architecture inspection):
// the database enum only distinguishes "statutory" from "private" and
// has no way to represent family-insured (familienversichert) or
// uninsured (nicht versichert) applicants. Family-insured applicants are
// represented as "statutory" for now; uninsured applicants cannot be
// represented at all with the current enum. Widening this would require
// a schema migration and a product decision — out of scope here, and
// not something this options file silently works around.
export const HEALTH_INSURANCE_TYPE_OPTIONS: AdditionalInfoOption[] = [
  { value: "statutory", label: "Gesetzlich versichert" },
  { value: "private", label: "Privat versichert" },
];

export const HEALTH_INSURANCE_TYPE_VALUES = new Set(
  HEALTH_INSURANCE_TYPE_OPTIONS.map((option) => option.value),
);

// Canonical form-level representation for the three boolean questions
// (isEuCitizen, hasResidencePermit, hasWorkPermit). The underlying
// database columns are boolean, but a native HTML <select> needs string
// option values — "yes"/"no" are the form-safe stand-ins, converted to
// actual booleans only at the payload boundary (toAdditionalInfoPayload),
// never stored as real boolean values inside a <option value="...">.
export const YES_NO_OPTIONS: AdditionalInfoOption[] = [
  { value: "yes", label: "Ja" },
  { value: "no", label: "Nein" },
];

export const YES_NO_VALUES = new Set(YES_NO_OPTIONS.map((option) => option.value));
