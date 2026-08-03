import { z } from "zod";
import { optionalFromSet, requiredText } from "@/lib/onboarding/form-validators";
import { HEALTH_INSURANCE_TYPE_VALUES, YES_NO_VALUES } from "@/lib/onboarding/additional-info-options";

const MAX_NAME_LENGTH = 100;
const MAX_RELATIONSHIP_LENGTH = 100;
const MAX_PROVIDER_NAME_LENGTH = 150;
const MAX_PHONE_LENGTH = 30;

// Same permissive character-class approach already established in
// address-schema.ts's local requiredPhone (not exported there, so
// duplicated locally rather than imported — extracting it to a shared
// module is out of this ticket's scope): digits, +, -, (), and
// whitespace. No length/format/country-code enforcement, no
// libphonenumber, no E.164 normalization.
const PHONE_PATTERN = /^[0-9+\-()\s]+$/;

function requiredPhone(message: string) {
  return z
    .string()
    .trim()
    .min(1, message)
    .max(MAX_PHONE_LENGTH, `Bitte geben Sie höchstens ${MAX_PHONE_LENGTH} Zeichen ein.`)
    .regex(PHONE_PATTERN, "Bitte geben Sie eine gültige Telefonnummer ein.");
}

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// Same deterministic, UTC-based calendar-validity check already
// established in personal-data-schema.ts/employment-schema.ts,
// duplicated locally rather than imported (neither is exported from a
// shared module, and extracting one is out of this ticket's scope). No
// past/future constraint is applied here — see the field comment below
// for why.
function isValidCalendarDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export const additionalInfoSchema = z
  .object({
    healthInsuranceType: optionalFromSet(
      HEALTH_INSURANCE_TYPE_VALUES,
      "Bitte wählen Sie Ihre Art der Krankenversicherung aus.",
    ).refine((value) => value !== "", "Bitte wählen Sie Ihre Art der Krankenversicherung aus."),

    // Required for both statutory and private — no differing rule per
    // insurance type, per the ticket's explicit instruction.
    healthInsuranceProviderName: requiredText(
      MAX_PROVIDER_NAME_LENGTH,
      "Bitte geben Sie den Namen Ihrer Krankenkasse bzw. Ihres Versicherers ein.",
    ),

    emergencyFirstName: requiredText(
      MAX_NAME_LENGTH,
      "Bitte geben Sie den Vornamen der Notfallkontaktperson ein.",
    ),
    emergencyLastName: requiredText(
      MAX_NAME_LENGTH,
      "Bitte geben Sie den Nachnamen der Notfallkontaktperson ein.",
    ),
    // Free text, no fixed vocabulary — there is no relationship enum in
    // the database, unlike currentStatus/preferredEmploymentType.
    emergencyRelationship: requiredText(
      MAX_RELATIONSHIP_LENGTH,
      "Bitte geben Sie die Beziehung zur Notfallkontaktperson ein.",
    ),
    emergencyPhone: requiredPhone(
      "Bitte geben Sie die Telefonnummer der Notfallkontaktperson ein.",
    ),

    isEuCitizen: optionalFromSet(
      YES_NO_VALUES,
      "Bitte geben Sie an, ob Sie EU-Bürger/in sind.",
    ).refine((value) => value !== "", "Bitte geben Sie an, ob Sie EU-Bürger/in sind."),

    // Optional at the per-field level — emptiness is only invalid
    // conditionally (see the superRefine below, mirroring the
    // otherCurrentStatus pattern in employment-schema.ts), not
    // unconditionally. Still constrained to the canonical yes/no set
    // whenever a value is present, regardless of isEuCitizen.
    hasResidencePermit: optionalFromSet(
      YES_NO_VALUES,
      "Bitte geben Sie an, ob Sie einen Aufenthaltstitel besitzen.",
    ),
    hasWorkPermit: optionalFromSet(
      YES_NO_VALUES,
      "Bitte geben Sie an, ob Sie eine Arbeitserlaubnis besitzen.",
    ),

    // Optional regardless of EU-citizen status — the schema has no way
    // to distinguish a permanent ("unbefristet") permit from a simply
    // missing expiry date, so forcing a date here would incorrectly
    // block valid permanent-permit cases. No past/future constraint is
    // applied either; this ticket only validates that a *provided*
    // value is a real calendar date.
    permitValidUntil: z
      .string()
      .trim()
      .refine(
        (value) => value === "" || isValidCalendarDate(value),
        "Bitte geben Sie ein gültiges Ablaufdatum ein.",
      ),
  })
  // Cross-field rule: hasResidencePermit and hasWorkPermit are only
  // required when isEuCitizen is "no". This can't be expressed as a
  // per-field rule (a field's own schema can't see its siblings), so
  // it's enforced here instead — never in React, never in SQL. Mirrors
  // employment-schema.ts's otherCurrentStatus conditional exactly.
  .superRefine((values, ctx) => {
    if (values.isEuCitizen === "no") {
      if (values.hasResidencePermit === "") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Bitte geben Sie an, ob Sie einen Aufenthaltstitel besitzen.",
          path: ["hasResidencePermit"],
        });
      }
      if (values.hasWorkPermit === "") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Bitte geben Sie an, ob Sie eine Arbeitserlaubnis besitzen.",
          path: ["hasWorkPermit"],
        });
      }
    }
  });

// Deliberately a flat object of plain strings — matches what the HTML
// form fields actually produce, so it can be used directly as both the
// useForm<> generic and the validated onSubmit payload, with no
// schema-transform/generic gymnastics. Same pattern as
// EmploymentFormValues/AddressFormValues. isEuCitizen/hasResidencePermit/
// hasWorkPermit stay "yes"/"no"/"" strings by design — only
// toAdditionalInfoPayload converts them to booleans.
export type AdditionalInfoFormValues = z.infer<typeof additionalInfoSchema>;

export type AdditionalInfoPayload = {
  healthInsuranceType: string;
  healthInsuranceProviderName: string;
  emergencyFirstName: string;
  emergencyLastName: string;
  emergencyRelationship: string;
  emergencyPhone: string;
  isEuCitizen: boolean;
  hasResidencePermit: boolean | null;
  hasWorkPermit: boolean | null;
  permitValidUntil: string | null;
};

// Converts the already-validated, already-trimmed form strings to the
// payload's shape at the client/server boundary — kept separate from
// the Zod schema itself so the schema's validated shape stays a plain,
// simple all-string object. Relies entirely on already-validated
// values; performs no additional validation, normalization, or database
// access.
//
// EU citizens always have all three permit fields forced to null here,
// even if a stale non-empty value exists in the form state (e.g. the
// applicant answered "no" to EU citizenship, filled in permit details,
// then switched back to "yes" — react-hook-form would otherwise keep
// those stale values in form state after the fields are hidden, exactly
// like otherCurrentStatus in employment-schema.ts/employment-form.tsx).
export function toAdditionalInfoPayload(
  values: AdditionalInfoFormValues,
): AdditionalInfoPayload {
  const isEuCitizen = values.isEuCitizen === "yes";

  if (isEuCitizen) {
    return {
      healthInsuranceType: values.healthInsuranceType,
      healthInsuranceProviderName: values.healthInsuranceProviderName,
      emergencyFirstName: values.emergencyFirstName,
      emergencyLastName: values.emergencyLastName,
      emergencyRelationship: values.emergencyRelationship,
      emergencyPhone: values.emergencyPhone,
      isEuCitizen: true,
      hasResidencePermit: null,
      hasWorkPermit: null,
      permitValidUntil: null,
    };
  }

  return {
    healthInsuranceType: values.healthInsuranceType,
    healthInsuranceProviderName: values.healthInsuranceProviderName,
    emergencyFirstName: values.emergencyFirstName,
    emergencyLastName: values.emergencyLastName,
    emergencyRelationship: values.emergencyRelationship,
    emergencyPhone: values.emergencyPhone,
    isEuCitizen: false,
    hasResidencePermit: values.hasResidencePermit === "yes",
    hasWorkPermit: values.hasWorkPermit === "yes",
    permitValidUntil: values.permitValidUntil === "" ? null : values.permitValidUntil,
  };
}
