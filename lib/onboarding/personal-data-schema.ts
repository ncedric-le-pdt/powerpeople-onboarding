import { z } from "zod";
import { COUNTRY_NAMES } from "@/lib/data/country-utils";
import {
  BRANCH_VALUES_SET,
  GENDER_VALUES,
  MARITAL_STATUS_VALUES,
  SALUTATION_VALUES,
} from "@/lib/onboarding/personal-data-options";
import { optionalFromSet, requiredText } from "@/lib/onboarding/form-validators";
import { calculateAge } from "@/lib/utils/age";

const MAX_NAME_LENGTH = 100;
const MAX_TEXT_LENGTH = 100;

// Permissive Unicode name pattern — deliberately not an ASCII-only regex.
// Letters from any script (\p{L}), combining marks for some accented
// compositions (\p{M}), spaces, hyphens, and both straight and curly
// apostrophes, so names like "Anaïs", "O'Brien", "Müller-Lüdenscheid",
// or "Nguyễn" are all valid.
const NAME_PATTERN = /^[\p{L}\p{M}'’\- ]+$/u;

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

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

function isNotFutureDate(value: string): boolean {
  const [year, month, day] = value.split("-").map(Number);
  const asUtc = Date.UTC(year, month - 1, day);
  const now = new Date();
  const todayUtc = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  return asUtc <= todayUtc;
}

const MINIMUM_AGE_YEARS = 16;

// Only actually evaluates the age once the date is already well-formed
// (the earlier isValidCalendarDate refine reports malformed input on
// its own) — guarding here avoids calculateAge running on a garbage
// string and firing a second, unrelated-looking error alongside it.
function isAtLeastMinimumAge(value: string): boolean {
  return !isValidCalendarDate(value) || calculateAge(value) >= MINIMUM_AGE_YEARS;
}

function requiredName(message: string) {
  return z
    .string()
    .trim()
    .min(1, message)
    .max(MAX_NAME_LENGTH, `Bitte geben Sie höchstens ${MAX_NAME_LENGTH} Zeichen ein.`)
    .regex(
      NAME_PATTERN,
      "Bitte verwenden Sie nur Buchstaben, Leerzeichen, Bindestriche und Apostrophe.",
    );
}

export const personalDataSchema = z.object({
  firstName: requiredName("Bitte geben Sie Ihren Vornamen ein."),
  lastName: requiredName("Bitte geben Sie Ihren Nachnamen ein."),
  dateOfBirth: z
    .string()
    .min(1, "Bitte geben Sie ein gültiges Geburtsdatum ein.")
    .refine(isValidCalendarDate, "Bitte geben Sie ein gültiges Geburtsdatum ein.")
    .refine(isNotFutureDate, "Bitte geben Sie ein gültiges Geburtsdatum ein.")
    .refine(isAtLeastMinimumAge, "Sie müssen mindestens 16 Jahre alt sein."),
  // Required (Mannheim pilot ticket): every field on this first step is
  // now mandatory — this is the one onboarding step collected in full
  // before an applicant can be considered pilot-ready, unlike every
  // later step, which stays exactly as optional/conditional as before.
  placeOfBirth: requiredText(MAX_TEXT_LENGTH, "Bitte geben Sie Ihren Geburtsort ein."),
  // Same "optionalFromSet + refine non-empty" composition nationality
  // already used below, applied here for the same reason: a stored
  // value outside the current COUNTRY_NAMES set is still *displayed*
  // via personal-data-form.tsx's withUnknownValueFallback, so nothing
  // is silently hidden — this only blocks saving without picking a
  // supported value.
  countryOfBirth: optionalFromSet(
    COUNTRY_NAMES,
    "Bitte wählen Sie ein Land aus der Liste aus.",
  ).refine((value) => value !== "", "Bitte wählen Sie ein Land aus der Liste aus."),
  // Required (Ticket 5.11.6B) — nationality is now the sole,
  // authoritative source for EU/non-EU classification, so an empty or
  // unrecognized value can no longer be saved. A stored value that
  // isn't in the current COUNTRY_NAMES set (legacy or otherwise
  // unrecognized) is still *displayed* via personal-data-form.tsx's
  // existing withUnknownValueFallback mechanism — this refine only
  // blocks it from being re-saved as-is, exactly like every other
  // optionalFromSet field's canonical-value enforcement, just now
  // unconditionally required rather than allowing an empty selection.
  nationality: optionalFromSet(
    COUNTRY_NAMES,
    "Bitte wählen Sie eine Staatsangehörigkeit aus der Liste aus.",
  ).refine((value) => value !== "", "Bitte wählen Sie eine Staatsangehörigkeit aus der Liste aus."),
  // Required (Ticket #79): only Herr/Frau. This schema also runs inside
  // savePersonalDataAction, so it is the server-side validation too; the
  // database CHECK constraint and submit_applicant_onboarding enforce the
  // same set independently.
  salutation: optionalFromSet(SALUTATION_VALUES, "Bitte wählen Sie eine Anrede aus.").refine(
    (value) => value !== "",
    "Bitte wählen Sie eine Anrede aus.",
  ),
  gender: optionalFromSet(GENDER_VALUES, "Bitte wählen Sie eine gültige Option aus.").refine(
    (value) => value !== "",
    "Bitte wählen Sie eine gültige Option aus.",
  ),
  maritalStatus: optionalFromSet(
    MARITAL_STATUS_VALUES,
    "Bitte wählen Sie eine gültige Option aus.",
  ).refine((value) => value !== "", "Bitte wählen Sie eine gültige Option aus."),
  // Required (branch/Standort ticket): arbitrary strings are rejected —
  // only the 5 canonical branch names (BRANCH_VALUES_SET) are ever
  // accepted, same optionalFromSet + refine-non-empty composition as
  // every other controlled-choice field on this step. This is
  // client-side validation only; update_personal_data's own
  // public.branch_enum parameter is the server-side enforcement that
  // actually matters (see that migration).
  branch: optionalFromSet(
    BRANCH_VALUES_SET,
    "Bitte wählen Sie einen Standort aus der Liste aus.",
  ).refine((value) => value !== "", "Bitte wählen Sie einen Standort aus der Liste aus."),
});

// Deliberately a flat all-string type — matches what the HTML form
// fields actually hold (including empty optional fields), so it can be
// used directly as both the useForm<> generic and the validated
// onSubmit payload, with no schema-transform/generic gymnastics.
export type PersonalDataFormValues = z.infer<typeof personalDataSchema>;

export type PersonalDataPayload = {
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  // Every field below is required (Mannheim pilot ticket) or already
  // was (nationality, Ticket 5.11.6B) — the schema's own refine() calls
  // guarantee a non-empty, canonical value by the time
  // toPersonalDataPayload runs, so there is no "" -> null conversion to
  // perform for any field on this step anymore.
  placeOfBirth: string;
  countryOfBirth: string;
  nationality: string;
  salutation: string;
  gender: string;
  maritalStatus: string;
  branch: string;
};

export function toPersonalDataPayload(
  values: PersonalDataFormValues,
): PersonalDataPayload {
  return {
    firstName: values.firstName,
    lastName: values.lastName,
    dateOfBirth: values.dateOfBirth,
    placeOfBirth: values.placeOfBirth,
    countryOfBirth: values.countryOfBirth,
    nationality: values.nationality,
    salutation: values.salutation,
    gender: values.gender,
    maritalStatus: values.maritalStatus,
    branch: values.branch,
  };
}
