import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { toStoredBankIdentification, type BankIdentificationRow } from "@/lib/bank/stored";
import { bankNameLabel, bicLabel, type StoredBankIdentification } from "@/lib/bank/types";
import { resolveBankView } from "@/lib/bank/resolve";
import type { CrossCheckBank } from "@/lib/lohn/cross-check";

// The bank section for the Lohn applicant page (BANK-02): account holder,
// IBAN, and the bank identification stored with that IBAN.
//
// lohn_get_applicant_bank authorizes itself exactly like
// lohn_get_applicant_profile: the branch is derived from lohn_users inside the
// database and the applicant must be a Lohn work item of that branch (P0002
// otherwise). The caller passes only the Lohn user id from the verified
// session. Whether Lohn may CHANGE the bank section is decided, as for every
// other section, by the staff correction RPC - not here.
//
// The full IBAN is approved for authorized Lohn staff, like Steuer-ID and
// Sozialversicherungsnummer: rendered only by a Server Component, never
// logged (only the error code is), never exported.

export type LohnApplicantBank = {
  accountHolder: string | null;
  iban: string | null;
  bankIdentification: StoredBankIdentification;
};

export type GetLohnApplicantBankResult =
  | { status: "found"; bank: LohnApplicantBank }
  | { status: "not_found" }
  // The read failed (for example an application build newer than the database).
  // The page still renders; the rest of the applicant data is unaffected.
  | { status: "unavailable" };

type BankRpcRow = BankIdentificationRow & {
  account_holder: string | null;
  iban: string | null;
};

export async function getLohnApplicantBank(
  lohnUserId: string,
  applicantId: string,
): Promise<GetLohnApplicantBankResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("lohn_get_applicant_bank", {
    p_lohn_user_id: lohnUserId,
    p_applicant_id: applicantId,
  });

  if (error) {
    if (error.code === "P0002") return { status: "not_found" };
    console.error("Failed to load lohn applicant bank", { code: error.code ?? "UNKNOWN" });
    return { status: "unavailable" };
  }

  const row = ((data ?? []) as BankRpcRow[])[0];
  if (!row) return { status: "not_found" };

  return {
    status: "found",
    bank: {
      accountHolder: row.account_holder,
      iban: row.iban,
      bankIdentification: toStoredBankIdentification(row),
    },
  };
}

/**
 * The banking rows of the Lohn Bankverbindung card: holder, and the bank
 * identified for the stored IBAN (stored identification if it still describes
 * the IBAN, otherwise identified live; neutral wording when there is none).
 */
export function toCrossCheckBank(bank: LohnApplicantBank): CrossCheckBank {
  const view = resolveBankView(bank.iban, bank.bankIdentification);
  return {
    accountHolder: bank.accountHolder,
    bankName: view.state === "none" ? null : bankNameLabel(view),
    bic: view.state === "none" ? null : bicLabel(view),
  };
}
