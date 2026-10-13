import { describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  BANK_DIRECTORY_META,
  BANK_DIRECTORY_VERSION,
  identifyBankFromIban,
  lookupBankCode,
} from "@/lib/bank/directory";

// IBANs below were generated with the ISO 13616 mod-97 algorithm for the
// Bankleitzahl in question; the bank names/BICs are the Bundesbank's own.
const COMMERZBANK = "DE89370400440532013000"; // BLZ 37040044
const DKB = "DE02120300000000202051"; // BLZ 12030000
const UNKNOWN_BLZ = "DE37999999990123456789"; // BLZ 99999999
const NO_BIC = "DE52600500090123456789"; // BLZ 60050009 (published without BIC)
const GB = "GB29NWBK60161331926819";
const FR = "FR1420041010050500013M02606";

describe("identifyBankFromIban", () => {
  test("a valid German IBAN with a known Bankleitzahl is identified with name and BIC", () => {
    expect(identifyBankFromIban(COMMERZBANK)).toEqual({
      status: "identified",
      bankCode: "37040044",
      bankName: "Commerzbank",
      bic: "COBADEFFXXX",
      directoryVersion: BANK_DIRECTORY_VERSION,
    });
    expect(identifyBankFromIban(DKB)).toMatchObject({
      status: "identified",
      bankName: "Deutsche Kreditbank Berlin",
      bic: "BYLADEM1001",
    });
  });

  test("spaces and lowercase do not matter", () => {
    expect(identifyBankFromIban("de89 3704 0044 0532 0130 00")).toMatchObject({ status: "identified", bankCode: "37040044" });
  });

  test("a bank without a published BIC is identified with bic null - no BIC is invented", () => {
    const result = identifyBankFromIban(NO_BIC);
    expect(result).toMatchObject({ status: "identified", bankCode: "60050009", bic: null });
    expect(result && result.status === "identified" && result.bankName).toBe("ZV Landesbank Baden-Württemberg ISE");
  });

  test("a German IBAN whose Bankleitzahl is not in the directory is not_found, never guessed", () => {
    expect(identifyBankFromIban(UNKNOWN_BLZ)).toEqual({
      status: "not_found",
      bankCode: "99999999",
      directoryVersion: BANK_DIRECTORY_VERSION,
    });
  });

  test("a Bankleitzahl the Bundesbank deletes at this validity date is not_found", () => {
    // the build script excludes every Merkmal-1 record marked "D"
    for (const code of BANK_DIRECTORY_META.deletedAtThisDate) {
      expect(lookupBankCode(code)).toBeNull();
    }
    expect(BANK_DIRECTORY_META.deletedAtThisDate.length).toBeGreaterThan(0);
  });

  test("a non-German IBAN is not_applicable: no bank and no BIC", () => {
    expect(identifyBankFromIban(GB)).toEqual({ status: "not_applicable", directoryVersion: BANK_DIRECTORY_VERSION });
    expect(identifyBankFromIban(FR)).toEqual({ status: "not_applicable", directoryVersion: BANK_DIRECTORY_VERSION });
  });

  test.each([
    ["an empty string", ""],
    ["whitespace", "   "],
    ["null", null],
    ["undefined", undefined],
    ["a bad checksum", "DE89370400440532013001"],
    ["too short", "DE8937040044"],
    ["letters in the account part", "DE89370400440532O13000"],
  ])("returns null for %s (not a valid IBAN)", (_label, input) => {
    expect(identifyBankFromIban(input as string | null | undefined)).toBeNull();
  });

  test("a valid-looking DE IBAN that is not 22 characters long yields not_found without a code", () => {
    // generic ISO 13616 validity (15-34 characters) is what the application accepts today
    const longDe = makeIban("DE", "370400440532013000123");
    expect(identifyBankFromIban(longDe)).toEqual({ status: "not_found", bankCode: null, directoryVersion: BANK_DIRECTORY_VERSION });
  });
});

describe("lookupBankCode", () => {
  test("rejects anything that is not exactly eight digits", () => {
    for (const code of ["", "1234567", "123456789", "3704004A", " 37040044", "37040044 ", "__proto__", "constructor", "toString"]) {
      expect(lookupBankCode(code)).toBeNull();
    }
  });

  test("returns the Merkmal-1 record verbatim", () => {
    expect(lookupBankCode("37040044")).toEqual({ bankName: "Commerzbank", bic: "COBADEFFXXX" });
    expect(lookupBankCode("10000000")).toEqual({ bankName: "Bundesbank", bic: "MARKDEF1100" });
  });
});

/** Builds an IBAN with correct check digits for tests. */
function makeIban(country: string, bban: string): string {
  const numeric = (text: string) => [...text].map((c) => (c >= "A" && c <= "Z" ? String(c.charCodeAt(0) - 55) : c)).join("");
  let remainder = 0;
  for (const digit of numeric(bban + country + "00")) remainder = (remainder * 10 + Number(digit)) % 97;
  return `${country}${String(98 - remainder).padStart(2, "0")}${bban}`;
}
