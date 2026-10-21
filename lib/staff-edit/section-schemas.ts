import { z } from "zod";
import { personalDataSchema } from "@/lib/onboarding/personal-data-schema";
import { addressSchema } from "@/lib/onboarding/address-schema";
import { createEmploymentSchema, type EmploymentDateContext } from "@/lib/onboarding/employment-schema";
import { bankDetailsSchema } from "@/lib/onboarding/bank-details-schema";
import { createAdditionalInfoSchema } from "@/lib/onboarding/additional-info-schema";
import { STAFF_SECTION_FIELDS, type StaffFieldDefinition, type StaffSection } from "@/lib/staff-edit/field-registry";

// Staff validation is the applicant flow's validation, not a second system:
// every section schema below is the canonical Zod schema (or a pick of it).
// The staff-specific part is only the tolerance for UNCHANGED historical
// values (see isTolerated): a staff member correcting one field must not be
// blocked by an unchanged old value that no longer satisfies a temporal or
// option-list rule. The database applies the same distinction.

export type StaffFormValues = Record<string, string>;
export type StaffDbValues = Record<string, string | number | boolean | null>;

export function staffSchemaFor(section: StaffSection, context: EmploymentDateContext) {
  switch (section) {
    case "personal":
      // Nationality and branch are not editable here.
      return personalDataSchema.omit({ nationality: true, branch: true });
    case "address":
      return addressSchema;
    case "employment":
      return createEmploymentSchema(context);
    case "bank":
      return bankDetailsSchema.pick({ accountHolder: true, iban: true });
    case "tax":
      return bankDetailsSchema.pick({ taxId: true, taxIdProvidedToOtherEmployer: true });
    case "insurance":
      return z.object({
        socialSecurityNumber: bankDetailsSchema.shape.socialSecurityNumber,
        ...createAdditionalInfoSchema(false).pick({
          insuranceType: true,
          insuranceStatus: true,
          providerName: true,
        }).shape,
      });
    case "residence":
      // Only offered for a stored non-EU applicant; the database refuses it otherwise.
      return createAdditionalInfoSchema(false).pick({
        residencePermitValidUntil: true,
        workPermitValidUntil: true,
      });
  }
}

// An unchanged, non-empty value that fails one of these rules is historical
// drift (an old start date now in the past, a retired option, a prior-agency
// period that left the rolling window) and is not re-judged.
const TOLERATED_WHEN_UNCHANGED_AND_FILLED = new Set([
  "gender",
  "maritalStatus",
  "countryOfBirth",
  "desiredStartDate",
  "priorAgencyFrom",
  "priorAgencyTo",
]);

// Questions that pre-date the questionnaire stay unanswered (NULL) when the
// staff member does not answer them either.
const TOLERATED_WHEN_UNCHANGED_AND_EMPTY = new Set([
  "hasSecondaryEmployment",
  "hadTempAgencyEmployment18m",
  "hadShortTermEmploymentThisYear",
  // Historical rows carry NULL (never Nein); staff may correct the Steuer-ID without answering it.
  "taxIdProvidedToOtherEmployer",
]);

// Conditional details that were introduced after older applicants answered
// (employer and Beschäftigungsumfang of the Hauptbeschäftigung, type and
// employer of a Nebenbeschäftigung): an empty, unchanged detail is tolerated
// only while the answer that makes it required is unchanged too. Changing the
// parent (e.g. status job_seeking -> employed) re-judges it. The database
// applies the same rule per group of fields.
const TOLERATED_EMPTY_WITH_UNCHANGED_PARENTS: Record<string, readonly string[]> = {
  currentEmployerName: ["currentStatus"],
  currentEmploymentType: ["currentStatus"],
  secondaryEmploymentType: ["hasSecondaryEmployment"],
  secondaryEmployerName: ["hasSecondaryEmployment", "secondaryEmploymentType"],
};

function sameValue(formKey: string, submitted: StaffFormValues, stored: StaffFormValues): boolean {
  return (submitted[formKey] ?? "").trim() === (stored[formKey] ?? "").trim();
}

// The only issue a prior-agency START date can carry is "start after end"; that
// is caused by a changed end date, which must never be excused by the unchanged start.
const FILLED_TOLERANCE_REQUIRES_UNCHANGED: Record<string, readonly string[]> = {
  priorAgencyFrom: ["priorAgencyTo"],
};

function isTolerated(formKey: string, submitted: StaffFormValues, stored: StaffFormValues): boolean {
  if (!sameValue(formKey, submitted, stored)) return false;
  const next = (submitted[formKey] ?? "").trim();
  if (TOLERATED_WHEN_UNCHANGED_AND_FILLED.has(formKey)) {
    const required = FILLED_TOLERANCE_REQUIRES_UNCHANGED[formKey] ?? [];
    return next !== "" && required.every((other) => sameValue(other, submitted, stored));
  }
  if (TOLERATED_WHEN_UNCHANGED_AND_EMPTY.has(formKey)) return next === "";
  const parents = TOLERATED_EMPTY_WITH_UNCHANGED_PARENTS[formKey];
  if (parents) return next === "" && parents.every((parent) => sameValue(parent, submitted, stored));
  return false;
}

export type StaffValidationResult =
  | { ok: true; values: StaffDbValues }
  | { ok: false; fieldErrors: Record<string, string> };

const GENERIC_FIELD_ERROR = "Bitte überprüfen Sie diese Angabe.";

export function validateStaffSection(
  section: StaffSection,
  input: StaffFormValues,
  stored: StaffFormValues,
  context: EmploymentDateContext,
): StaffValidationResult {
  const fields = STAFF_SECTION_FIELDS[section];
  const allowed = new Set(fields.map((f) => f.formKey));

  // Whole-section saves only: no missing and no extra keys, all strings.
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) return { ok: false, fieldErrors: { _form: GENERIC_FIELD_ERROR } };
  }
  const submitted: StaffFormValues = {};
  for (const f of fields) {
    const value = input[f.formKey];
    if (typeof value !== "string") return { ok: false, fieldErrors: { _form: GENERIC_FIELD_ERROR } };
    submitted[f.formKey] = value;
  }

  const parsed = staffSchemaFor(section, context).safeParse(submitted);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const formKey = String(issue.path[0] ?? "_form");
      if (isTolerated(formKey, submitted, stored)) continue;
      if (!(formKey in fieldErrors)) fieldErrors[formKey] = issue.message;
    }
    if (Object.keys(fieldErrors).length > 0) return { ok: false, fieldErrors };
  }

  // Conversion starts from the trimmed submitted strings. The database
  // normalizes (IBAN / Steuer-ID / SSN spacing and case) and validates again.
  return { ok: true, values: toDbValues(fields, submitted) };
}

export function toDbValues(fields: readonly StaffFieldDefinition[], form: StaffFormValues): StaffDbValues {
  const result: StaffDbValues = {};
  for (const f of fields) {
    const raw = (form[f.formKey] ?? "").trim();
    if (raw === "") {
      result[f.key] = null;
    } else if (f.kind === "bool") {
      result[f.key] = raw === "yes";
    } else if (f.kind === "int") {
      result[f.key] = Number(raw);
    } else {
      result[f.key] = raw;
    }
  }
  return result;
}

/** Stored database values -> the strings the canonical form schemas work with. */
export function toFormValues(
  fields: readonly StaffFieldDefinition[],
  db: Record<string, unknown>,
): StaffFormValues {
  const result: StaffFormValues = {};
  for (const f of fields) {
    const value = db[f.key];
    if (value === null || value === undefined) {
      result[f.formKey] = "";
    } else if (f.kind === "bool") {
      result[f.formKey] = value ? "yes" : "no";
    } else {
      result[f.formKey] = String(value);
    }
  }
  return result;
}
