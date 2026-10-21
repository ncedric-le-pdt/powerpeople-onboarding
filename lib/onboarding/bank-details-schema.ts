import { z } from "zod";
import { requiredText } from "@/lib/onboarding/form-validators";
import { YES_NO_VALUES } from "@/lib/onboarding/employment-options";
import { normalizeIban, isValidIban } from "@/lib/utils/iban";
import { normalizeTaxId, isValidTaxId } from "@/lib/utils/tax-id";
import {
  normalizeSocialSecurityNumber,
  isValidSocialSecurityNumber,
} from "@/lib/utils/social-security-number";

const MAX_ACCOUNT_HOLDER_LENGTH = 100;

export const bankDetailsSchema = z.object({
  accountHolder: requiredText(
    MAX_ACCOUNT_HOLDER_LENGTH,
    "Bitte geben Sie den Kontoinhaber ein.",
  ),
  // Normalize first (trim, remove internal spaces, uppercase), then
  // validate the normalized form — matches Ticket 5.4's requirement
  // that the schema stores the normalized value, not the raw input.
  // Emptiness is checked *after* normalizing so whitespace-only input
  // is correctly treated as missing, not as a formatting error.
  iban: z
    .string()
    .transform((value) => normalizeIban(value))
    .refine((normalized) => normalized.length > 0, {
      message: "Bitte geben Sie Ihre IBAN ein.",
    })
    .refine((normalized) => isValidIban(normalized), {
      message: "Bitte geben Sie eine gültige IBAN ein.",
    }),
  // Optional (Ticket 5.11.5): normalize first, same as iban, but an
  // empty normalized result is now valid (whitespace-only input is
  // treated as "not supplied", same as every other optional text field
  // in this project). Only a *supplied* (non-empty) value is still
  // checked against the Steuer-ID checksum, keeping the existing German
  // invalid-format message unchanged.
  taxId: z
    .string()
    .transform((value) => normalizeTaxId(value))
    .refine(
      (normalized) => normalized.length === 0 || isValidTaxId(normalized),
      { message: "Bitte geben Sie eine gültige Steuer-ID ein." },
    ),
  // Required explicit Ja/Nein (Steuer-ID follow-up question), asked whether or not a
  // Steuer-ID was entered. "yes"/"no" are form-safe stand-ins for the database boolean;
  // "" means unanswered and is refused here, so an unanswered question can never be saved
  // (and never turns into Nein). There is deliberately no default.
  taxIdProvidedToOtherEmployer: z
    .string()
    .trim()
    .refine((value) => YES_NO_VALUES.has(value), {
      message:
        "Bitte geben Sie an, ob Sie Ihre Steuer-ID bei einem anderen Arbeitgeber abgegeben haben.",
    }),
  // Optional (Ticket P1-A2), exactly like taxId: normalize first (trim,
  // remove internal spaces, uppercase), treat an empty normalized result
  // as "not supplied", and check only a supplied value against the
  // § 2 VKVV structure and check digit.
  socialSecurityNumber: z
    .string()
    .transform((value) => normalizeSocialSecurityNumber(value))
    .refine(
      (normalized) =>
        normalized.length === 0 || isValidSocialSecurityNumber(normalized),
      { message: "Bitte geben Sie eine gültige Sozialversicherungsnummer ein." },
    ),
});

// Deliberately a flat object of plain strings — matches what the HTML
// form field actually produces once react-hook-form's zodResolver
// applies the schema's transform on submit, so it can be used directly
// as both the useForm<> generic and the validated onSubmit payload,
// with no schema-transform/generic gymnastics. Same pattern as
// PersonalDataFormValues and AddressFormValues.
export type BankDetailsFormValues = z.infer<typeof bankDetailsSchema>;

export type BankDetailsPayload = {
  accountHolder: string;
  iban: string;
  taxId: string | null;
  /** Always an explicit answer: the schema refuses "" before a payload is built. */
  taxIdProvidedToOtherEmployer: boolean;
  socialSecurityNumber: string | null;
};

// accountHolder and iban are required, so they pass through unchanged
// (the schema's transform already normalized iban). taxId is optional
// (Ticket 5.11.5): the schema's transform already normalized it, so an
// empty string here means "not supplied" and is converted to null —
// the database, not an empty string, is what should represent a
// missing Steuer-ID. socialSecurityNumber (Ticket P1-A2) follows the
// exact same empty-string-to-null rule.
export function toBankDetailsPayload(
  values: BankDetailsFormValues,
): BankDetailsPayload {
  return {
    accountHolder: values.accountHolder,
    iban: values.iban,
    taxId: values.taxId === "" ? null : values.taxId,
    taxIdProvidedToOtherEmployer: values.taxIdProvidedToOtherEmployer === "yes",
    socialSecurityNumber:
      values.socialSecurityNumber === "" ? null : values.socialSecurityNumber,
  };
}

/**
 * Steuer-ID follow-up question: whether an IN-PROGRESS applicant still has to answer it. Only a
 * stored NULL counts as unanswered - Nein (false) is an answer. Pure guidance for the Review page;
 * the authority is submit_applicant_onboarding (P0004, hint tax_id_other_employer_missing).
 */
export function taxIdQuestionNeedsAttention(draft: {
  taxIdProvidedToOtherEmployer: boolean | null;
}): boolean {
  // typeof, not === null: anything that is not a stored boolean is unanswered, never Nein.
  return typeof draft.taxIdProvidedToOtherEmployer !== "boolean";
}

/**
 * BANK-01: whether stored bank details cannot be submitted yet — the account
 * holder is missing or whitespace-only, or the IBAN is missing or invalid.
 * Pure guidance for the Review page (the database is the authority, see
 * submit_applicant_onboarding); judged exactly like the RPC: a stored IBAN
 * is checked in its normalized form.
 */
export function bankDetailsNeedAttention(draft: {
  accountHolder: string | null;
  iban: string | null;
}): boolean {
  if ((draft.accountHolder ?? "").trim() === "") return true;
  return !isValidIban(normalizeIban(draft.iban ?? ""));
}
