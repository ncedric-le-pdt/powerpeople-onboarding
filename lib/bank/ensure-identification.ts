import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { identifyBankFromIban } from "@/lib/bank/directory";
import { toIdentificationRpcParams } from "@/lib/bank/resolve";

/**
 * Before a submission snapshot is taken: an applicant who saved the IBAN BEFORE the bank
 * identification existed (BANK-02) has an IBAN but no stored identification, and may submit
 * without reopening the bank step. Derive the missing identification from the stored IBAN on
 * the server and store it with origin "derived_at_submission" - so the evidence neither claims
 * the bank step determined it nor records "not recorded" for a bank that can be identified.
 *
 * Safety properties (the database enforces all of them, derive_missing_bank_identification):
 *  - only fills a MISSING identification; an existing one (what the applicant saw, with the
 *    directory edition of that time) is never replaced or refreshed;
 *  - the result is stored only if it describes the IBAN stored RIGHT NOW (row lock first), so a
 *    concurrent IBAN correction can never receive a stale identification;
 *  - only for an applicant who is still in progress.
 *
 * Best effort by design: an unidentifiable IBAN, a database error or a thrown exception must
 * never stop a submission - the snapshot then simply records what is stored ("not recorded").
 * Logs error codes only, never an IBAN.
 */
export async function ensureBankIdentification(applicantId: string): Promise<void> {
  try {
    const supabase = createAdminClient();

    const { data, error } = await supabase
      .from("applicant_profiles")
      .select("iban, bank_lookup_status")
      .eq("applicant_id", applicantId)
      .maybeSingle();

    if (error) {
      console.error("Failed to read bank identification state", { code: error.code ?? "UNKNOWN" });
      return;
    }
    if (!data || data.bank_lookup_status !== null || !data.iban) {
      return;
    }

    const identification = identifyBankFromIban(data.iban);
    if (!identification) {
      return;
    }

    const params = toIdentificationRpcParams(identification);
    const { error: rpcError } = await supabase.rpc("derive_missing_bank_identification", {
      p_applicant_id: applicantId,
      p_bank_code: params.p_bank_code,
      p_bank_name: params.p_bank_name,
      p_bic: params.p_bic,
      p_bank_lookup_status: params.p_bank_lookup_status,
      p_bank_directory_version: params.p_bank_directory_version,
    });

    if (rpcError) {
      console.error("Failed to derive missing bank identification", { code: rpcError.code ?? "UNKNOWN" });
    }
  } catch {
    console.error("Failed to derive missing bank identification", { code: "EXCEPTION" });
  }
}
