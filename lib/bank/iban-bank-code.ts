import { isValidIban, normalizeIban } from "@/lib/utils/iban";

/**
 * What the German bank directory can say about an IBAN, decided from the IBAN
 * alone (browser-safe, no directory access):
 *  - `invalid`: not a valid IBAN (nothing to identify)
 *  - `foreign`: valid, but not German - the German directory does not apply
 *  - `german`: valid German IBAN; `bankCode` is its 8-digit Bankleitzahl
 *    (characters 5-12), or null if the IBAN is not the 22 characters a German
 *    IBAN has (existing validation accepts it; no bank can be derived)
 */
export type IbanBankCodeInfo =
  | { kind: "invalid" }
  | { kind: "foreign" }
  | { kind: "german"; bankCode: string | null };

export const GERMAN_IBAN_LENGTH = 22;

export function classifyIbanForBankLookup(rawIban: string | null | undefined): IbanBankCodeInfo {
  const iban = normalizeIban(rawIban ?? "");
  if (!isValidIban(iban)) return { kind: "invalid" };
  if (!iban.startsWith("DE")) return { kind: "foreign" };
  if (iban.length !== GERMAN_IBAN_LENGTH) return { kind: "german", bankCode: null };
  const bankCode = iban.slice(4, 12);
  return /^[0-9]{8}$/.test(bankCode) ? { kind: "german", bankCode } : { kind: "german", bankCode: null };
}
