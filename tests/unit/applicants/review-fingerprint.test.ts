import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { reviewFingerprint, reviewedBankFingerprints } from "@/lib/applicants/review-fingerprint";

// The serialisation is a contract with public.internal_review_fingerprint (supabase/migrations/
// 20261028090000): the same text must come out on both sides. The database side is compared
// against this implementation in tests/integration/database/submission-review-guard.test.ts.

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

describe("reviewFingerprint", () => {
  test("serialises each value as '<UTF-8 byte length>:<value>', a missing value as '~', joined by '|'", () => {
    expect(reviewFingerprint(["Max", "DE89"])).toBe(sha("3:Max|4:DE89"));
    expect(reviewFingerprint(["Max", null])).toBe(sha("3:Max|~"));
    expect(reviewFingerprint([null, null, null])).toBe(sha("~|~|~"));
  });

  test("an empty string is not a missing value", () => {
    expect(reviewFingerprint([""])).toBe(sha("0:"));
    expect(reviewFingerprint([""])).not.toBe(reviewFingerprint([null]));
  });

  test("the length is counted in UTF-8 BYTES, not characters (umlauts, emoji)", () => {
    expect(reviewFingerprint(["Müller"])).toBe(sha("7:Müller"));
    expect(reviewFingerprint(["A😀"])).toBe(sha("5:A😀"));
  });

  test("values cannot be shifted across the separator", () => {
    expect(reviewFingerprint(["a|b", "c"])).not.toBe(reviewFingerprint(["a", "b|c"]));
    expect(reviewFingerprint(["ab", "c"])).not.toBe(reviewFingerprint(["a", "bc"]));
  });

  test("no normalisation: whitespace and case differences are different values", () => {
    expect(reviewFingerprint(["DE89 3704"])).not.toBe(reviewFingerprint(["DE893704"]));
    expect(reviewFingerprint(["Max"])).not.toBe(reviewFingerprint(["max"]));
  });

  test("lowercase hex of 64 characters", () => {
    expect(reviewFingerprint(["x"])).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("reviewedBankFingerprints", () => {
  const base = {
    accountHolder: "Max Mustermann",
    iban: "DE89370400440532013000",
    bank: { status: "identified", bankName: "Commerzbank", bic: "COBADEFFXXX" },
  };

  test("the account fingerprint covers holder and IBAN, the bank fingerprint covers status, name and BIC", () => {
    const fingerprints = reviewedBankFingerprints(base);
    expect(fingerprints.accountSha256).toBe(reviewFingerprint(["Max Mustermann", "DE89370400440532013000"]));
    expect(fingerprints.bankSha256).toBe(reviewFingerprint(["identified", "Commerzbank", "COBADEFFXXX"]));
  });

  test("a changed IBAN or holder changes the account fingerprint only", () => {
    const original = reviewedBankFingerprints(base);
    const otherIban = reviewedBankFingerprints({ ...base, iban: "DE02120300000000202051" });
    const otherHolder = reviewedBankFingerprints({ ...base, accountHolder: "Erika Mustermann" });
    expect(otherIban.accountSha256).not.toBe(original.accountSha256);
    expect(otherHolder.accountSha256).not.toBe(original.accountSha256);
    expect(otherIban.bankSha256).toBe(original.bankSha256);
  });

  test("a changed bank name, BIC or status changes the bank fingerprint only", () => {
    const original = reviewedBankFingerprints(base);
    for (const bank of [
      { ...base.bank, bankName: "Neuer Name" },
      { ...base.bank, bic: null },
      { status: "not_found", bankName: null, bic: null },
    ]) {
      const changed = reviewedBankFingerprints({ ...base, bank });
      expect(changed.bankSha256).not.toBe(original.bankSha256);
      expect(changed.accountSha256).toBe(original.accountSha256);
    }
  });

  test("the directory EDITION is not part of what was shown: the same facts from another edition are the same fingerprint", () => {
    // (the input type carries no edition at all)
    expect(reviewedBankFingerprints(base)).toEqual(reviewedBankFingerprints({ ...base }));
  });

  test("nothing readable leaks into the fingerprints", () => {
    const text = JSON.stringify(reviewedBankFingerprints(base));
    expect(text).not.toMatch(/Mustermann|DE89|Commerzbank|COBA/);
  });
});
