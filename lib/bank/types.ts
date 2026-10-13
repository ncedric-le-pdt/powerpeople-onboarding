// Shared (browser-safe) types and German wording for bank identification
// (BANK-02). Nothing here touches the bank directory itself - see
// lib/bank/directory.ts (server only) for the lookup.

export type BankLookupStatus = "identified" | "not_found" | "not_applicable";

/**
 * Result of identifying the bank behind an IBAN, always derived on the server
 * from the Bundesbank directory. `directoryVersion` is the directory's validity
 * date (YYYY-MM-DD) the answer is based on.
 */
export type BankIdentification =
  | { status: "identified"; bankCode: string; bankName: string; bic: string | null; directoryVersion: string }
  // German IBAN whose Bankleitzahl is not in the directory (bankCode null: not a 22-character German IBAN).
  | { status: "not_found"; bankCode: string | null; directoryVersion: string }
  // Non-German IBAN: the German directory cannot answer, nothing is invented.
  | { status: "not_applicable"; directoryVersion: string };

/** The identification columns of applicant_profiles; all null = never determined (legacy rows). */
export type StoredBankIdentification = {
  status: BankLookupStatus | null;
  bankCode: string | null;
  bankName: string | null;
  bic: string | null;
  directoryVersion: string | null;
  identifiedAt: string | null;
};

export const EMPTY_STORED_BANK_IDENTIFICATION: StoredBankIdentification = {
  status: null,
  bankCode: null,
  bankName: null,
  bic: null,
  directoryVersion: null,
  identifiedAt: null,
};

/** What a screen shows. `none` = no (valid) IBAN to identify a bank for. */
export type BankView =
  | { state: "identified"; bankName: string; bic: string | null }
  | { state: "not_found" }
  | { state: "not_applicable" }
  | { state: "none" };

/** Answer of the applicant-facing lookup (Bankleitzahl only; never the full IBAN). */
export type BankLookupResponse =
  | { status: "identified"; bankName: string; bic: string | null }
  | { status: "not_found" }
  | { status: "error" };

export const BANK_NOT_FOUND_LABEL = "Bank nicht automatisch erkannt";
export const BANK_NOT_APPLICABLE_LABEL = "Nicht ermittelt (nur für deutsche IBANs)";
export const BANK_NO_BIC_LABEL = "Nicht veröffentlicht";
export const BANK_NOT_AVAILABLE_LABEL = "–";

export function bankNameLabel(view: BankView): string {
  switch (view.state) {
    case "identified":
      return view.bankName;
    case "not_found":
      return BANK_NOT_FOUND_LABEL;
    case "not_applicable":
      return BANK_NOT_APPLICABLE_LABEL;
    case "none":
      return BANK_NOT_AVAILABLE_LABEL;
  }
}

export function bicLabel(view: BankView): string {
  if (view.state !== "identified") return BANK_NOT_AVAILABLE_LABEL;
  return view.bic ?? BANK_NO_BIC_LABEL;
}
