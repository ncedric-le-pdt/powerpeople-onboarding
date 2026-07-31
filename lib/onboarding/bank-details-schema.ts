import { z } from "zod";
import { requiredText } from "@/lib/onboarding/form-validators";
import { normalizeIban, isValidIban } from "@/lib/utils/iban";
import { normalizeTaxId, isValidTaxId } from "@/lib/utils/tax-id";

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
  // Same normalize-then-validate approach as iban, reusing
  // normalizeTaxId/isValidTaxId from lib/utils/tax-id.ts rather than
  // duplicating the checksum logic here.
  taxId: z
    .string()
    .transform((value) => normalizeTaxId(value))
    .refine((normalized) => normalized.length > 0, {
      message: "Bitte geben Sie Ihre Steuer-ID ein.",
    })
    .refine((normalized) => isValidTaxId(normalized), {
      message: "Bitte geben Sie eine gültige Steuer-ID ein.",
    }),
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
  taxId: string;
};

// All fields are required, so there is no empty-to-null conversion to
// perform here (unlike toPersonalDataPayload/toAddressPayload, which
// each handle at least one optional field) — the schema's transform
// already normalized both iban and taxId, so this is a pure
// passthrough. No additional transformation happens outside the
// validation layer.
export function toBankDetailsPayload(
  values: BankDetailsFormValues,
): BankDetailsPayload {
  return {
    accountHolder: values.accountHolder,
    iban: values.iban,
    taxId: values.taxId,
  };
}
