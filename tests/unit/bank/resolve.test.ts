import { describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  effectiveBankFacts,
  initialBankLookupSeed,
  isIdentificationBoundToIban,
  resolveBankView,
  toIdentificationRpcParams,
} from "@/lib/bank/resolve";
import { BANK_DIRECTORY_VERSION, identifyBankFromIban } from "@/lib/bank/directory";
import {
  BANK_NOT_APPLICABLE_LABEL,
  BANK_NOT_FOUND_LABEL,
  BANK_NO_BIC_LABEL,
  EMPTY_STORED_BANK_IDENTIFICATION,
  bankNameLabel,
  bicLabel,
  type StoredBankIdentification,
} from "@/lib/bank/types";
import { toStoredBankIdentification } from "@/lib/bank/stored";

const COMMERZBANK = "DE89370400440532013000";
const DKB = "DE02120300000000202051";
const UNKNOWN_BLZ = "DE37999999990123456789";
const GB = "GB29NWBK60161331926819";

const stored = (overrides: Partial<StoredBankIdentification>): StoredBankIdentification => ({
  ...EMPTY_STORED_BANK_IDENTIFICATION,
  ...overrides,
});

const COMMERZBANK_STORED = stored({
  status: "identified",
  bankCode: "37040044",
  bankName: "Commerzbank (as stored)",
  bic: "COBADEFFXXX",
  directoryVersion: "2026-06-08",
  identifiedAt: "2026-07-01T10:00:00Z",
});

describe("toIdentificationRpcParams", () => {
  test("identified: every column", () => {
    expect(toIdentificationRpcParams(identifyBankFromIban(COMMERZBANK))).toEqual({
      p_bank_code: "37040044",
      p_bank_name: "Commerzbank",
      p_bic: "COBADEFFXXX",
      p_bank_lookup_status: "identified",
      p_bank_directory_version: BANK_DIRECTORY_VERSION,
    });
  });

  test("not_found keeps the Bankleitzahl but no name or BIC", () => {
    expect(toIdentificationRpcParams(identifyBankFromIban(UNKNOWN_BLZ))).toEqual({
      p_bank_code: "99999999",
      p_bank_name: null,
      p_bic: null,
      p_bank_lookup_status: "not_found",
      p_bank_directory_version: BANK_DIRECTORY_VERSION,
    });
  });

  test("not_applicable carries no bank data at all", () => {
    expect(toIdentificationRpcParams(identifyBankFromIban(GB))).toEqual({
      p_bank_code: null,
      p_bank_name: null,
      p_bic: null,
      p_bank_lookup_status: "not_applicable",
      p_bank_directory_version: BANK_DIRECTORY_VERSION,
    });
  });

  test("no identification clears everything", () => {
    expect(toIdentificationRpcParams(null)).toEqual({
      p_bank_code: null,
      p_bank_name: null,
      p_bic: null,
      p_bank_lookup_status: null,
      p_bank_directory_version: null,
    });
  });
});

describe("isIdentificationBoundToIban (mirrors the database trigger)", () => {
  test("identified is bound only to a 22-character German IBAN with that Bankleitzahl", () => {
    expect(isIdentificationBoundToIban(COMMERZBANK, COMMERZBANK_STORED)).toBe(true);
    expect(isIdentificationBoundToIban("DE62370400440532013001", COMMERZBANK_STORED)).toBe(true); // same bank, other account
    expect(isIdentificationBoundToIban(DKB, COMMERZBANK_STORED)).toBe(false);
    expect(isIdentificationBoundToIban(GB, COMMERZBANK_STORED)).toBe(false);
    expect(isIdentificationBoundToIban(null, COMMERZBANK_STORED)).toBe(false);
  });

  test("not_found follows the same rule; without a code only for a German IBAN of another length", () => {
    const notFound = stored({ status: "not_found", bankCode: "99999999", directoryVersion: "2026-09-07" });
    expect(isIdentificationBoundToIban(UNKNOWN_BLZ, notFound)).toBe(true);
    expect(isIdentificationBoundToIban(COMMERZBANK, notFound)).toBe(false);
    expect(isIdentificationBoundToIban(GB, notFound)).toBe(false);
  });

  test("not_applicable is bound to any non-German IBAN and to nothing else", () => {
    const foreign = stored({ status: "not_applicable", directoryVersion: "2026-09-07" });
    expect(isIdentificationBoundToIban(GB, foreign)).toBe(true);
    expect(isIdentificationBoundToIban(COMMERZBANK, foreign)).toBe(false);
    expect(isIdentificationBoundToIban(null, foreign)).toBe(false);
  });

  test("a never-determined row is bound to nothing", () => {
    expect(isIdentificationBoundToIban(COMMERZBANK, EMPTY_STORED_BANK_IDENTIFICATION)).toBe(false);
  });
});

describe("resolveBankView", () => {
  test("a stored identification that still describes the IBAN is shown exactly as stored", () => {
    expect(resolveBankView(COMMERZBANK, COMMERZBANK_STORED)).toEqual({
      state: "identified",
      bankName: "Commerzbank (as stored)",
      bic: "COBADEFFXXX",
    });
  });

  test("a stored identification of ANOTHER bank is never shown for this IBAN", () => {
    const view = resolveBankView(DKB, COMMERZBANK_STORED);
    expect(view).toEqual({ state: "identified", bankName: "Deutsche Kreditbank Berlin", bic: "BYLADEM1001" });
  });

  test("a legacy row (never determined) is identified live from the IBAN", () => {
    expect(resolveBankView(COMMERZBANK, EMPTY_STORED_BANK_IDENTIFICATION)).toEqual({
      state: "identified",
      bankName: "Commerzbank",
      bic: "COBADEFFXXX",
    });
    expect(resolveBankView(COMMERZBANK, null)).toMatchObject({ state: "identified" });
  });

  test("unknown Bankleitzahl, foreign IBAN and a missing or invalid IBAN", () => {
    expect(resolveBankView(UNKNOWN_BLZ, null)).toEqual({ state: "not_found" });
    expect(resolveBankView(GB, null)).toEqual({ state: "not_applicable" });
    expect(resolveBankView(null, null)).toEqual({ state: "none" });
    expect(resolveBankView("DE00", null)).toEqual({ state: "none" });
    expect(resolveBankView("", COMMERZBANK_STORED)).toEqual({ state: "none" });
  });

  test("a stored not_found / not_applicable is shown as such", () => {
    expect(resolveBankView(UNKNOWN_BLZ, stored({ status: "not_found", bankCode: "99999999", directoryVersion: "2026-09-07" }))).toEqual({
      state: "not_found",
    });
    expect(resolveBankView(GB, stored({ status: "not_applicable", directoryVersion: "2026-09-07" }))).toEqual({ state: "not_applicable" });
  });
});

describe("labels", () => {
  test("neutral wording and no invented values", () => {
    expect(bankNameLabel({ state: "identified", bankName: "Commerzbank", bic: null })).toBe("Commerzbank");
    expect(bicLabel({ state: "identified", bankName: "Commerzbank", bic: null })).toBe(BANK_NO_BIC_LABEL);
    expect(bicLabel({ state: "identified", bankName: "Commerzbank", bic: "COBADEFFXXX" })).toBe("COBADEFFXXX");
    expect(bankNameLabel({ state: "not_found" })).toBe(BANK_NOT_FOUND_LABEL);
    expect(BANK_NOT_FOUND_LABEL).toBe("Bank nicht automatisch erkannt");
    expect(bankNameLabel({ state: "not_applicable" })).toBe(BANK_NOT_APPLICABLE_LABEL);
    expect(bicLabel({ state: "not_found" })).toBe("–");
    expect(bankNameLabel({ state: "none" })).toBe("–");
  });
});

describe("initialBankLookupSeed", () => {
  test("seeds the form for a saved German IBAN, from storage or live", () => {
    expect(initialBankLookupSeed(COMMERZBANK, COMMERZBANK_STORED)).toEqual({
      bankCode: "37040044",
      response: { status: "identified", bankName: "Commerzbank (as stored)", bic: "COBADEFFXXX" },
    });
    expect(initialBankLookupSeed(COMMERZBANK, null)).toMatchObject({ bankCode: "37040044" });
    expect(initialBankLookupSeed(UNKNOWN_BLZ, null)).toEqual({ bankCode: "99999999", response: { status: "not_found" } });
  });

  test("nothing to seed for foreign, invalid or missing IBANs", () => {
    expect(initialBankLookupSeed(GB, null)).toBeNull();
    expect(initialBankLookupSeed(null, null)).toBeNull();
    expect(initialBankLookupSeed("DE00", null)).toBeNull();
  });
});

describe("toStoredBankIdentification", () => {
  const row = {
    bank_code: "37040044",
    bank_name: "Commerzbank",
    bic: "COBADEFFXXX",
    bank_lookup_status: "identified",
    bank_directory_version: "2026-09-07",
    bank_identified_at: "2026-10-14T09:00:00Z",
  };

  test("maps a complete row", () => {
    expect(toStoredBankIdentification(row)).toEqual({
      status: "identified",
      bankCode: "37040044",
      bankName: "Commerzbank",
      bic: "COBADEFFXXX",
      directoryVersion: "2026-09-07",
      identifiedAt: "2026-10-14T09:00:00Z",
    });
  });

  test("a missing row, a null status and an unknown status all mean 'never determined'", () => {
    expect(toStoredBankIdentification(null)).toEqual(EMPTY_STORED_BANK_IDENTIFICATION);
    expect(toStoredBankIdentification(undefined)).toEqual(EMPTY_STORED_BANK_IDENTIFICATION);
    expect(toStoredBankIdentification({ ...row, bank_lookup_status: null })).toEqual(EMPTY_STORED_BANK_IDENTIFICATION);
    expect(toStoredBankIdentification({ ...row, bank_lookup_status: "weird" })).toEqual(EMPTY_STORED_BANK_IDENTIFICATION);
  });
});

describe("effectiveBankFacts (what the Review page shows, in the shape the database stores)", () => {
  const storedBank = (over: Partial<StoredBankIdentification>): StoredBankIdentification => ({
    status: "identified",
    bankCode: "37040044",
    bankName: "Gespeicherte Bank",
    bic: "TESTDEFFXXX",
    directoryVersion: "2020-01-01",
    identifiedAt: "2026-10-01T10:00:00Z",
    ...over,
  });

  test("a stored identification that describes the IBAN is used exactly as stored (an old edition stays old)", () => {
    expect(effectiveBankFacts(COMMERZBANK, storedBank({}))).toEqual({
      status: "identified",
      bankName: "Gespeicherte Bank",
      bic: "TESTDEFFXXX",
    });
  });

  test("a stored bank without a published BIC keeps the BIC null", () => {
    expect(effectiveBankFacts(COMMERZBANK, storedBank({ bic: null })).bic).toBeNull();
  });

  test("a stored not_found / not_applicable carries no name and no BIC, even if columns were filled", () => {
    expect(effectiveBankFacts(UNKNOWN_BLZ, storedBank({ status: "not_found", bankCode: "99999999", bankName: "X", bic: "Y" }))).toEqual({
      status: "not_found",
      bankName: null,
      bic: null,
    });
    expect(effectiveBankFacts(GB, storedBank({ status: "not_applicable", bankCode: null }))).toEqual({
      status: "not_applicable",
      bankName: null,
      bic: null,
    });
  });

  test("a stored identification of ANOTHER bank is ignored; the facts are derived from the IBAN", () => {
    const facts = effectiveBankFacts(DKB, storedBank({}));
    expect(facts.bankName).not.toBe("Gespeicherte Bank");
    expect(facts).toEqual({
      status: "identified",
      bankName: identifyBankFromIban(DKB) && (identifyBankFromIban(DKB) as { bankName: string }).bankName,
      bic: (identifyBankFromIban(DKB) as { bic: string | null }).bic,
    });
  });

  test("a draft saved before BANK-02 (nothing stored) is derived live, exactly like the database would store it", () => {
    const live = identifyBankFromIban(COMMERZBANK) as { bankName: string; bic: string | null };
    expect(effectiveBankFacts(COMMERZBANK, EMPTY_STORED_BANK_IDENTIFICATION)).toEqual({
      status: "identified",
      bankName: live.bankName,
      bic: live.bic,
    });
    expect(effectiveBankFacts(UNKNOWN_BLZ, null)).toEqual({ status: "not_found", bankName: null, bic: null });
    expect(effectiveBankFacts(GB, null)).toEqual({ status: "not_applicable", bankName: null, bic: null });
  });

  test.each([null, "", "not an iban"])("no usable IBAN (%j) -> no facts at all", (iban) => {
    expect(effectiveBankFacts(iban, EMPTY_STORED_BANK_IDENTIFICATION)).toEqual({ status: null, bankName: null, bic: null });
  });
});
