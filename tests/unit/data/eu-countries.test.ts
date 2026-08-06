import { describe, expect, test } from "vitest";
import { COUNTRIES } from "@/lib/data/countries";
import {
  EU_COUNTRY_CODES,
  deriveEuCitizenshipFromNationality,
  resolveCountryByStoredValue,
} from "@/lib/data/eu-countries";

// Supersedes Ticket 5.12.1's tests/unit/eu-countries.test.ts smoke file —
// every assertion from that file (Deutschland→true, Kamerun→false,
// unknown→null) is preserved below as part of this comprehensive
// coverage, so nothing from that ticket's baseline is lost.

describe("EU_COUNTRY_CODES", () => {
  test("contains exactly 27 unique ISO codes", () => {
    expect(EU_COUNTRY_CODES.size).toBe(27);
  });

  test.each(Array.from(EU_COUNTRY_CODES))(
    "every EU code (%s) resolves to a real COUNTRIES record",
    (code) => {
      const record = COUNTRIES.find((country) => country.code === code);
      expect(record).toBeDefined();
    },
  );
});

describe("deriveEuCitizenshipFromNationality — EU members", () => {
  test.each(Array.from(EU_COUNTRY_CODES))(
    "stored nationality for EU code %s derives true",
    (code) => {
      const record = COUNTRIES.find((country) => country.code === code);
      if (!record) throw new Error(`No COUNTRIES record for EU code ${code}`);
      expect(deriveEuCitizenshipFromNationality(record.name)).toBe(true);
    },
  );
});

describe("deriveEuCitizenshipFromNationality — representative non-EU", () => {
  test.each([
    ["Schweiz", false],
    ["Norwegen", false],
    ["Island", false],
    ["Liechtenstein", false],
    ["Vereinigtes Königreich", false],
    ["Türkei", false],
    ["Ukraine", false],
    ["Kamerun", false],
  ])("%s derives %s", (nationality, expected) => {
    expect(deriveEuCitizenshipFromNationality(nationality as string)).toBe(expected);
  });
});

describe("deriveEuCitizenshipFromNationality — unknown handling", () => {
  test("empty string derives null", () => {
    expect(deriveEuCitizenshipFromNationality("")).toBeNull();
  });

  test("whitespace derives null", () => {
    expect(deriveEuCitizenshipFromNationality("   ")).toBeNull();
  });

  test("unrecognized value derives null", () => {
    expect(deriveEuCitizenshipFromNationality("Not A Real Country")).toBeNull();
  });

  test('legacy "Kenyan" derives null (not a stored country name)', () => {
    expect(deriveEuCitizenshipFromNationality("Kenyan")).toBeNull();
  });

  // Not tested: passing `null` itself. deriveEuCitizenshipFromNationality's
  // signature is `(value: string)`, not `(value: string | null)` — calling
  // it with null is not supported by the type and would require bypassing
  // TypeScript, which is exactly the "assumption not supported by the
  // code" this ticket says not to test.
});

describe("resolveCountryByStoredValue", () => {
  test("resolves the canonical stored German name", () => {
    const record = resolveCountryByStoredValue("Deutschland");
    expect(record?.code).toBe("DE");
  });

  test("does not resolve a search alias as if it were the stored value", () => {
    // "Germany" is a searchAlias for Deutschland, not the stored value —
    // production logic (personal-data-schema.ts's optionalFromSet over
    // COUNTRY_NAMES) never treats an alias as a valid saved nationality.
    expect(resolveCountryByStoredValue("Germany")).toBeUndefined();
  });

  test("returns undefined for an unrecognized value", () => {
    expect(resolveCountryByStoredValue("Not A Real Country")).toBeUndefined();
  });

  test("is deterministic across repeated calls", () => {
    const first = resolveCountryByStoredValue("Frankreich");
    const second = resolveCountryByStoredValue("Frankreich");
    expect(first).toEqual(second);
  });
});

describe("COUNTRIES dataset integrity", () => {
  test("has no duplicate ISO codes", () => {
    const codes = COUNTRIES.map((country) => country.code);
    expect(new Set(codes).size).toBe(codes.length);
  });

  test("has no duplicate stored names", () => {
    const names = COUNTRIES.map((country) => country.name);
    expect(new Set(names).size).toBe(names.length);
  });
});
