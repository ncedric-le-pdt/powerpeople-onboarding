import { createHash } from "node:crypto";

// Fingerprints of what the applicant's Review page showed about the bank (EIN-01C).
//
// The Review page is rendered at one moment and submitted at another. If the account holder, the
// IBAN or the bank facts change in between (a second tab, a newer directory edition for a draft
// whose bank is derived), the submission would otherwise record the NEW information next to a
// confirmation given for the OLD. The server therefore fingerprints what it showed, the browser
// echoes the fingerprints back, and the submit RPC refuses when the stored state no longer matches
// (supabase/migrations/20261028090000_submit_v2_reviewed_bank_guard.sql). The fingerprints are a
// guard against stale pages, not evidence: they are not stored and not part of the snapshot.
//
// The serialisation MUST equal public.internal_review_fingerprint: per value
// "<UTF-8 byte length>:<value>", '~' for a missing value, joined by '|', SHA-256 over the UTF-8
// bytes, lowercase hex. Equality is exact on the stored text (no normalisation).

export function reviewFingerprint(values: readonly (string | null)[]): string {
  const text = values
    .map((value) => (value === null ? "~" : `${Buffer.byteLength(value, "utf8")}:${value}`))
    .join("|");
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export type ReviewedBankFingerprints = {
  /** account holder + IBAN, as stored */
  accountSha256: string;
  /** bank lookup status + bank name + BIC, as shown */
  bankSha256: string;
};

export function reviewedBankFingerprints(input: {
  accountHolder: string | null;
  iban: string | null;
  bank: { status: string | null; bankName: string | null; bic: string | null };
}): ReviewedBankFingerprints {
  return {
    accountSha256: reviewFingerprint([input.accountHolder, input.iban]),
    bankSha256: reviewFingerprint([input.bank.status, input.bank.bankName, input.bank.bic]),
  };
}
