import {
  EMPTY_STORED_BANK_IDENTIFICATION,
  type BankLookupStatus,
  type StoredBankIdentification,
} from "@/lib/bank/types";

/** The identification columns as they come back from the database (snake_case). */
export type BankIdentificationRow = {
  bank_code: string | null;
  bank_name: string | null;
  bic: string | null;
  bank_lookup_status: string | null;
  bank_directory_version: string | null;
  bank_identified_at: string | null;
};

const BANK_LOOKUP_STATUSES: readonly BankLookupStatus[] = ["identified", "not_found", "not_applicable"];

/** Row -> StoredBankIdentification; a missing or unknown status means "never determined". */
export function toStoredBankIdentification(row: BankIdentificationRow | null | undefined): StoredBankIdentification {
  if (!row) return EMPTY_STORED_BANK_IDENTIFICATION;
  const status = BANK_LOOKUP_STATUSES.find((candidate) => candidate === row.bank_lookup_status);
  if (!status) return EMPTY_STORED_BANK_IDENTIFICATION;
  return {
    status,
    bankCode: row.bank_code,
    bankName: row.bank_name,
    bic: row.bic,
    directoryVersion: row.bank_directory_version,
    identifiedAt: row.bank_identified_at,
  };
}
