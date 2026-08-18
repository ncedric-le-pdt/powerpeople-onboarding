import { z } from "zod";
import { COUNTRY_NAMES } from "@/lib/data/country-utils";
import { isKnownGermanPostalCode, isWellFormedGermanPostalCode } from "@/lib/data/postal-code-utils";
import { optionalText, optionalFromSet, requiredText } from "@/lib/onboarding/form-validators";

const MAX_TEXT_LENGTH = 100;
const MAX_POSTAL_CODE_LENGTH = 12;
const MAX_PHONE_LENGTH = 30;

// Only Germany has a real, verifiable postal-code dataset behind it
// (lib/data/german-postal-codes.ts) — every other COUNTRY_NAMES value
// keeps the previous, lenient "any non-empty text" rule via the base
// postalCode field below. This is a cross-field rule (its outcome
// depends on the sibling `country` field), so it's implemented as a
// superRefine on the whole object rather than inside the per-field
// chain, which cannot see other fields.
const GERMANY_COUNTRY_NAME = "Deutschland";

const GERMAN_POSTAL_CODE_FORMAT_MESSAGE = "Die Postleitzahl muss aus genau 5 Ziffern bestehen.";
const GERMAN_POSTAL_CODE_UNKNOWN_MESSAGE =
  "Diese Postleitzahl existiert nicht. Bitte überprüfen Sie Ihre Eingabe.";

// Same permissive character-class approach already established in
// lib/validation/start-form.ts for the intake phone number — digits,
// +, -, (), and whitespace. No length/format/country-code enforcement,
// no libphonenumber, no E.164 normalization.
const PHONE_PATTERN = /^[0-9+\-()\s]+$/;

function requiredPhone(message: string) {
  return z
    .string()
    .trim()
    .min(1, message)
    .max(MAX_PHONE_LENGTH, `Bitte geben Sie höchstens ${MAX_PHONE_LENGTH} Zeichen ein.`)
    .regex(PHONE_PATTERN, "Bitte geben Sie eine gültige Telefonnummer ein.");
}

export const addressSchema = z.object({
  street: requiredText(MAX_TEXT_LENGTH, "Bitte geben Sie Ihre Straße ein."),
  houseNumber: requiredText(20, "Bitte geben Sie die Hausnummer ein."),
  addressAddition: optionalText(MAX_TEXT_LENGTH),
  postalCode: requiredText(MAX_POSTAL_CODE_LENGTH, "Bitte geben Sie Ihre Postleitzahl ein."),
  city: requiredText(MAX_TEXT_LENGTH, "Bitte geben Sie Ihre Stadt ein."),
  // Required, unlike countryOfBirth/nationality in Personal Data — reuses
  // the exact same COUNTRY_NAMES set and membership-check strategy
  // (optionalFromSet), with an added non-empty check on top, since the
  // Address step's country is a mandatory field rather than an optional
  // one. No separate country-matching logic is introduced.
  country: optionalFromSet(COUNTRY_NAMES, "Bitte wählen Sie ein Land aus der Liste aus.").refine(
    (value) => value !== "",
    "Bitte wählen Sie ein Land aus der Liste aus.",
  ),
  contactPhone: requiredPhone("Bitte geben Sie Ihre Telefonnummer ein."),
}).superRefine((values, ctx) => {
  if (values.country !== GERMANY_COUNTRY_NAME) {
    return;
  }

  if (!isWellFormedGermanPostalCode(values.postalCode)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["postalCode"],
      message: GERMAN_POSTAL_CODE_FORMAT_MESSAGE,
    });
    return;
  }

  if (!isKnownGermanPostalCode(values.postalCode)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["postalCode"],
      message: GERMAN_POSTAL_CODE_UNKNOWN_MESSAGE,
    });
  }
});

// Deliberately a flat all-string type — matches what the HTML form
// fields actually hold, so it can be used directly as both the
// useForm<> generic and the validated onSubmit payload, with no
// schema-transform/generic gymnastics. Same pattern as
// PersonalDataFormValues.
export type AddressFormValues = z.infer<typeof addressSchema>;

export type AddressPayload = {
  street: string;
  houseNumber: string;
  addressAddition: string | null;
  postalCode: string;
  city: string;
  country: string;
  contactPhone: string;
};

// Converts the one optional field's empty string to null at the
// client/server boundary, right before it's sent to be saved — kept
// separate from the Zod schema itself so the schema's validated shape
// stays a plain, simple all-string object. Mirrors
// toPersonalDataPayload exactly.
export function toAddressPayload(values: AddressFormValues): AddressPayload {
  return {
    street: values.street,
    houseNumber: values.houseNumber,
    addressAddition: values.addressAddition === "" ? null : values.addressAddition,
    postalCode: values.postalCode,
    city: values.city,
    country: values.country,
    contactPhone: values.contactPhone,
  };
}
