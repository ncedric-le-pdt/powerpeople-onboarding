import { z } from "zod";
import { COUNTRY_NAMES } from "@/lib/data/country-utils";
import { optionalText, optionalFromSet, requiredText } from "@/lib/onboarding/form-validators";

const MAX_TEXT_LENGTH = 100;
const MAX_POSTAL_CODE_LENGTH = 12;
const MAX_PHONE_LENGTH = 30;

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
