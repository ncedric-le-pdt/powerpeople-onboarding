import "server-only";
import directory from "@/lib/data/german-bank-directory.json";
import { classifyIbanForBankLookup } from "@/lib/bank/iban-bank-code";
import type { BankIdentification } from "@/lib/bank/types";

// Lookup in the vendored Bundesbank Bankleitzahlendatei (docs/bank-directory.md).
// Server only: the directory (~200 KB) is never shipped to the browser and the
// lookup never leaves this process - no third-party service sees any IBAN.

type DirectoryEntry = readonly [bankName: string, bic: string | null];

// The JSON is generated and validated by scripts/bank-directory/build-directory.mjs (every entry is [name, bic|null]).
const BANKS = directory.banks as unknown as Readonly<Record<string, DirectoryEntry>>;

/** Validity start of the vendored directory (YYYY-MM-DD). Stored with every identification. */
export const BANK_DIRECTORY_VERSION: string = directory.meta.validFrom;

export const BANK_DIRECTORY_META = directory.meta;

/** The payment-relevant directory record of a Bankleitzahl, or null when it is not in the directory. */
export function lookupBankCode(bankCode: string): { bankName: string; bic: string | null } | null {
  if (!/^[0-9]{8}$/.test(bankCode)) return null;
  if (!Object.prototype.hasOwnProperty.call(BANKS, bankCode)) return null;
  const [bankName, bic] = BANKS[bankCode];
  return { bankName, bic };
}

/**
 * Identifies the bank for an IBAN. Returns null only when the input is not a
 * valid IBAN. Never guesses: a German Bankleitzahl that is not in the
 * directory is `not_found`, and a non-German IBAN is `not_applicable`.
 */
export function identifyBankFromIban(rawIban: string | null | undefined): BankIdentification | null {
  const info = classifyIbanForBankLookup(rawIban);
  if (info.kind === "invalid") return null;
  if (info.kind === "foreign") return { status: "not_applicable", directoryVersion: BANK_DIRECTORY_VERSION };
  if (info.bankCode === null) {
    return { status: "not_found", bankCode: null, directoryVersion: BANK_DIRECTORY_VERSION };
  }
  const entry = lookupBankCode(info.bankCode);
  if (!entry) {
    return { status: "not_found", bankCode: info.bankCode, directoryVersion: BANK_DIRECTORY_VERSION };
  }
  return {
    status: "identified",
    bankCode: info.bankCode,
    bankName: entry.bankName,
    bic: entry.bic,
    directoryVersion: BANK_DIRECTORY_VERSION,
  };
}
