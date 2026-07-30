import { z } from "zod";
import { COUNTRY_NAMES } from "@/lib/data/country-utils";
import { GENDER_VALUES, MARITAL_STATUS_VALUES } from "@/lib/onboarding/personal-data-options";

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

// Free-text optional field: trimmed and length-limited, no fixed
// vocabulary. placeOfBirth stays free text per Ticket 5.2.1's scope.
function optionalText(maxLength: number) {
  return z
    .string()
    .trim()
    .max(maxLength, `Bitte geben Sie höchstens ${maxLength} Zeichen ein.`);
}

// Controlled-choice optional field: empty string (nothing selected) is
// always allowed; any non-empty value must be one of the canonical
// option values. This is the chosen backward-compatibility strategy
// (Ticket 5.2.1): a value that predates the current option list is
// never silently accepted and re-saved as-is — the applicant must
// consciously pick a supported value before the step can be saved
// again. The UI layer (personal-data-form.tsx) is responsible for
// still *displaying* an unrecognized stored value rather than hiding
// it, so nothing is silently deleted on load; only the save path
// enforces the canonical set.
function optionalFromSet(allowedValues: Set<string>, message: string) {
  return z
    .string()
    .trim()
    .refine((value) => value === "" || allowedValues.has(value), message);
}

export const personalDataSchema = z.object({
  firstName: requiredName("Bitte geben Sie Ihren Vornamen ein."),
  lastName: requiredName("Bitte geben Sie Ihren Nachnamen ein."),
  dateOfBirth: z
    .string()
    .min(1, "Bitte geben Sie ein gültiges Geburtsdatum ein.")
    .refine(isValidCalendarDate, "Bitte geben Sie ein gültiges Geburtsdatum ein.")
    .refine(isNotFutureDate, "Bitte geben Sie ein gültiges Geburtsdatum ein."),
  placeOfBirth: optionalText(MAX_TEXT_LENGTH),
  countryOfBirth: optionalFromSet(
    COUNTRY_NAMES,
    "Bitte wählen Sie ein Land aus der Liste aus.",
  ),
  nationality: optionalFromSet(
    COUNTRY_NAMES,
    "Bitte wählen Sie eine Staatsangehörigkeit aus der Liste aus.",
  ),
  gender: optionalFromSet(GENDER_VALUES, "Bitte wählen Sie eine gültige Option aus."),
  maritalStatus: optionalFromSet(
    MARITAL_STATUS_VALUES,
    "Bitte wählen Sie eine gültige Option aus.",
  ),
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
  placeOfBirth: string | null;
  countryOfBirth: string | null;
  nationality: string | null;
  gender: string | null;
  maritalStatus: string | null;
};

// Converts empty optional fields to null at the client/server boundary,
// right before they're sent to be saved — kept separate from the Zod
// schema itself so the schema's validated shape stays a plain, simple
// all-string object.
export function toPersonalDataPayload(
  values: PersonalDataFormValues,
): PersonalDataPayload {
  return {
    firstName: values.firstName,
    lastName: values.lastName,
    dateOfBirth: values.dateOfBirth,
    placeOfBirth: values.placeOfBirth === "" ? null : values.placeOfBirth,
    countryOfBirth: values.countryOfBirth === "" ? null : values.countryOfBirth,
    nationality: values.nationality === "" ? null : values.nationality,
    gender: values.gender === "" ? null : values.gender,
    maritalStatus: values.maritalStatus === "" ? null : values.maritalStatus,
  };
}
