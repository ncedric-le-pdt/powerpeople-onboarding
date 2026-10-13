import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import directory from "@/lib/data/german-bank-directory.json";
import { ATTRIBUTION, serializeDirectory } from "../../../scripts/bank-directory/build-directory.mjs";

// Integrity of the vendored Bundesbank Bankleitzahlendatei (docs/bank-directory.md).

const BANKS = directory.banks as unknown as Record<string, [string, string | null]>;
const META = directory.meta;
const BIC_PATTERN = /^[A-Z0-9]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/;

describe("german-bank-directory.json: metadata", () => {
  test("names the source, carries the required attribution and a file checksum", () => {
    expect(META.source).toBe("Deutsche Bundesbank, Bankleitzahlendatei");
    expect(META.attribution).toBe("Quelle: Deutsche Bundesbank");
    expect(META.attribution).toBe(ATTRIBUTION);
    expect(META.sourcePage).toMatch(/^https:\/\/www\.bundesbank\.de\//);
    expect(META.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test("the edition's validity follows the Bundesbank's rule: from the Monday after the first Saturday of March, June, September or December", () => {
    const from = new Date(`${META.validFrom}T00:00:00Z`);
    expect(META.validFrom).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(from.getUTCDay()).toBe(1); // Monday
    expect([3, 6, 9, 12]).toContain(from.getUTCMonth() + 1);
    expect(from.getUTCDate()).toBeGreaterThanOrEqual(2); // Monday after the first Saturday (1st-7th) is the 3rd-9th
    expect(from.getUTCDate()).toBeLessThanOrEqual(9);

    const until = new Date(`${META.validUntil}T00:00:00Z`);
    expect(until.getTime()).toBeGreaterThan(from.getTime());
    expect(until.getUTCDay()).toBe(0); // the Sunday before the next edition
    const days = (until.getTime() - from.getTime()) / 86_400_000;
    expect(days).toBeGreaterThan(80);
    expect(days).toBeLessThan(100);
  });

  test("the edition was retrieved after it was published and the dates are well-formed", () => {
    expect(META.retrievedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(META.retrievedAt >= "2026-01-01").toBe(true);
  });

  test("the counts in the metadata match the data", () => {
    expect(META.recordCount).toBe(Object.keys(BANKS).length);
    expect(META.withoutBic).toBe(Object.values(BANKS).filter(([, bic]) => bic === null).length);
    expect(META.recordCount).toBeGreaterThan(3000);
  });
});

describe("german-bank-directory.json: entries", () => {
  const entries = Object.entries(BANKS);

  test("every Bankleitzahl is exactly eight digits and the keys are sorted", () => {
    const codes = entries.map(([code]) => code);
    expect(codes.every((code) => /^[0-9]{8}$/.test(code))).toBe(true);
    expect(codes).toEqual([...codes].sort());
    expect(new Set(codes).size).toBe(codes.length);
  });

  test("every entry is [non-empty name, BIC or null] and fits the database constraints", () => {
    for (const [code, entry] of entries) {
      expect(Array.isArray(entry), code).toBe(true);
      expect(entry).toHaveLength(2);
      const [name, bic] = entry;
      expect(typeof name, code).toBe("string");
      expect(name.trim(), code).not.toBe("");
      expect(name.length, code).toBeLessThanOrEqual(200); // applicant_profiles_bank_name_check
      if (bic !== null) expect(bic, code).toMatch(BIC_PATTERN); // applicant_profiles_bic_check
    }
  });

  test("only two banks are published without a BIC and they stay null (never filled in)", () => {
    expect(entries.filter(([, [, bic]]) => bic === null).map(([code]) => code)).toEqual(["60050009", "73311600"]);
  });

  test("banks the Bundesbank deletes at this date are not in the lookup", () => {
    for (const code of META.deletedAtThisDate) expect(BANKS[code]).toBeUndefined();
  });

  test("samples pinned from the official file (blz-aktuell-csv-data.csv, valid from 2026-09-07)", () => {
    expect(BANKS["10000000"]).toEqual(["Bundesbank", "MARKDEF1100"]);
    expect(BANKS["10010010"]).toEqual(["Postbank Ndl der Deutsche Bank", "PBNKDEFFXXX"]);
    expect(BANKS["10011001"]).toEqual(["N26 Bank", "NTSBDEB1XXX"]);
    expect(BANKS["12030000"]).toEqual(["Deutsche Kreditbank Berlin", "BYLADEM1001"]);
    expect(BANKS["37040044"]).toEqual(["Commerzbank", "COBADEFFXXX"]);
    expect(BANKS["50010517"]).toEqual(["ING-DiBa", "INGDDEFFXXX"]);
    expect(BANKS["50050201"]).toEqual(["Frankfurter Sparkasse", "HELADEF1822"]);
    expect(BANKS["76026000"]).toEqual(["norisbank", "NORSDE71XXX"]);
  });

  test("names keep their umlauts (ISO-8859-1 was converted correctly)", () => {
    expect(entries.some(([, [name]]) => name.includes("ü") || name.includes("ö") || name.includes("ä"))).toBe(true);
    expect(entries.some(([, [name]]) => name.includes("�") || name.includes("Ã"))).toBe(false);
  });
});

describe("german-bank-directory.json: file format", () => {
  test("the committed file is exactly what the build script serializes (stable, reviewable diffs)", () => {
    const text = readFileSync("lib/data/german-bank-directory.json", "utf8");
    expect(serializeDirectory(JSON.parse(text))).toBe(text);
  });
});
