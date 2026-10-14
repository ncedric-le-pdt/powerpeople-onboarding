import "server-only";
import { normalizeIban } from "@/lib/utils/iban";
import { identifyBankFromIban } from "@/lib/bank/directory";
import { classifyIbanForBankLookup } from "@/lib/bank/iban-bank-code";
import type {
  BankIdentification,
  BankLookupResponse,
  BankLookupStatus,
  BankView,
  StoredBankIdentification,
} from "@/lib/bank/types";

/**
 * Columns for update_bank_details / set_bank_identification, derived from a
 * server-side identification. The browser never supplies any of them.
 */
export function toIdentificationRpcParams(identification: BankIdentification | null): {
  p_bank_code: string | null;
  p_bank_name: string | null;
  p_bic: string | null;
  p_bank_lookup_status: string | null;
  p_bank_directory_version: string | null;
} {
  if (!identification) {
    return { p_bank_code: null, p_bank_name: null, p_bic: null, p_bank_lookup_status: null, p_bank_directory_version: null };
  }
  return {
    p_bank_code: identification.status === "not_applicable" ? null : identification.bankCode,
    p_bank_name: identification.status === "identified" ? identification.bankName : null,
    p_bic: identification.status === "identified" ? identification.bic : null,
    p_bank_lookup_status: identification.status,
    p_bank_directory_version: identification.directoryVersion,
  };
}

/**
 * Does a stored identification describe this IBAN? Mirrors the database
 * trigger internal_applicant_profiles_bank_binding (20261025100000): the
 * database already clears an identification that does not, this is the same
 * rule for code that holds a row in memory.
 */
export function isIdentificationBoundToIban(iban: string | null, stored: StoredBankIdentification): boolean {
  if (stored.status === null) return false;
  const normalized = normalizeIban(iban ?? "");
  const german = normalized.startsWith("DE");
  const code = normalized.slice(4, 12);
  switch (stored.status) {
    case "identified":
      return german && normalized.length === 22 && stored.bankCode === code;
    case "not_found":
      return (
        german &&
        ((normalized.length === 22 && stored.bankCode === code) || (normalized.length !== 22 && stored.bankCode === null))
      );
    case "not_applicable":
      return normalized !== "" && !german;
  }
}

/**
 * The bank view for an applicant's stored IBAN.
 *  - a stored identification that still describes the IBAN is shown as stored
 *    (what was determined at save time, with the directory of that time);
 *  - a legacy row (never determined) is identified live from the IBAN so
 *    Office and Lohn see the bank for applicants saved before BANK-02. Nothing
 *    is written; the identification is persisted the next time the IBAN is
 *    saved.
 * Never throws and never invents data: no valid IBAN -> `none`.
 */
export function resolveBankView(iban: string | null, stored: StoredBankIdentification | null): BankView {
  if (stored && stored.status !== null && isIdentificationBoundToIban(iban, stored)) {
    if (stored.status === "identified" && stored.bankName !== null) {
      return { state: "identified", bankName: stored.bankName, bic: stored.bic };
    }
    if (stored.status === "not_found") return { state: "not_found" };
    if (stored.status === "not_applicable") return { state: "not_applicable" };
  }
  const live = identifyBankFromIban(iban);
  if (!live) return { state: "none" };
  switch (live.status) {
    case "identified":
      return { state: "identified", bankName: live.bankName, bic: live.bic };
    case "not_found":
      return { state: "not_found" };
    case "not_applicable":
      return { state: "not_applicable" };
  }
}

/**
 * The bank facts a screen shows for an IBAN, in the shape the database stores them (status,
 * bank name, BIC; name and BIC only for an identified bank): the stored identification when it
 * still describes the IBAN, otherwise derived live from the directory (a draft saved before
 * BANK-02), otherwise nothing (`status: null`). Used to fingerprint what the Review page showed.
 */
export function effectiveBankFacts(
  iban: string | null,
  stored: StoredBankIdentification | null,
): { status: BankLookupStatus | null; bankName: string | null; bic: string | null } {
  const from = (identification: {
    status: BankLookupStatus;
    bankName?: string | null;
    bic?: string | null;
  }) => ({
    status: identification.status,
    bankName: identification.status === "identified" ? (identification.bankName ?? null) : null,
    bic: identification.status === "identified" ? (identification.bic ?? null) : null,
  });

  if (stored && stored.status !== null && isIdentificationBoundToIban(iban, stored)) {
    return from({ status: stored.status, bankName: stored.bankName, bic: stored.bic });
  }
  const live = identifyBankFromIban(iban);
  if (!live) return { status: null, bankName: null, bic: null };
  return from(live.status === "identified" ? live : { status: live.status });
}

/**
 * Seed for the applicant form so an IBAN that is already saved shows its bank
 * immediately, without a lookup request: the Bankleitzahl and the answer for
 * it (from what is stored, or identified live for rows saved before BANK-02).
 * Null when there is nothing to show for the stored IBAN.
 */
export function initialBankLookupSeed(
  iban: string | null,
  stored: StoredBankIdentification | null,
): { bankCode: string; response: Exclude<BankLookupResponse, { status: "error" }> } | null {
  const info = classifyIbanForBankLookup(iban);
  if (info.kind !== "german" || info.bankCode === null) return null;
  const view = resolveBankView(iban, stored);
  if (view.state === "identified") {
    return { bankCode: info.bankCode, response: { status: "identified", bankName: view.bankName, bic: view.bic } };
  }
  if (view.state === "not_found") return { bankCode: info.bankCode, response: { status: "not_found" } };
  return null;
}
