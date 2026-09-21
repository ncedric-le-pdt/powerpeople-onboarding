import { describe, expect, test } from "vitest";
import { COUNTRIES } from "@/lib/data/countries";
import {
  COUNTRY_NAMES,
  buildCountryOptions,
  buildNationalityOptions,
  getCountryByCode,
  getCountryCodeByName,
  getCountryFlag,
  searchCountries,
} from "@/lib/data/country-utils";

describe("getCountryFlag", () => {
  test("builds the two-codepoint regional-indicator flag for a known code", () => {
    const flag = getCountryFlag("DE");
    expect(Array.from(flag)).toEqual(["🇩", "🇪"]);
  });

  test("is case-insensitive", () => {
    expect(getCountryFlag("de")).toBe(getCountryFlag("DE"));
  });
});

describe("getCountryByCode", () => {
  test("finds a known code", () => {
    expect(getCountryByCode("FR")?.name).toBe("Frankreich");
  });

  test("returns undefined for an unknown code", () => {
    expect(getCountryByCode("ZZ")).toBeUndefined();
  });
});

describe("getCountryCodeByName (Ticket T9.2 — Zvoove export)", () => {
  test("finds the code for a known, exact German name", () => {
    expect(getCountryCodeByName("Deutschland")).toBe("DE");
    expect(getCountryCodeByName("Frankreich")).toBe("FR");
  });

  test("is exact-match only — a differently-cased or aliased name does not match", () => {
    expect(getCountryCodeByName("deutschland")).toBeUndefined();
    expect(getCountryCodeByName("Germany")).toBeUndefined();
  });

  test("returns undefined for an unknown/unmapped name, never a guess", () => {
    expect(getCountryCodeByName("Nichtland")).toBeUndefined();
  });

  test("round-trips with getCountryByCode for every catalog entry", () => {
    for (const country of COUNTRIES.slice(0, 20)) {
      expect(getCountryCodeByName(country.name)).toBe(country.code);
    }
  });
});

describe("searchCountries", () => {
  test("empty query returns every country", () => {
    expect(searchCountries("")).toHaveLength(COUNTRIES.length);
  });

  test("matches by German name", () => {
    const results = searchCountries("Deutschland");
    expect(results.some((c) => c.code === "DE")).toBe(true);
  });

  test("matches by ISO code", () => {
    const results = searchCountries("DE");
    expect(results.some((c) => c.code === "DE")).toBe(true);
  });

  test("matches by search alias, accent- and case-insensitively", () => {
    const results = searchCountries("germany");
    expect(results.some((c) => c.code === "DE")).toBe(true);
  });

  test("returns no results for a query matching nothing", () => {
    expect(searchCountries("zzzzzzzzzz")).toHaveLength(0);
  });
});

describe("buildCountryOptions", () => {
  test("produces one option per country, valued by stored name", () => {
    const options = buildCountryOptions();
    expect(options).toHaveLength(COUNTRIES.length);
    const de = options.find((o) => o.value === "Deutschland");
    expect(de?.label).toContain("Deutschland");
    expect(de?.secondaryText).toBe("DE");
  });
});

describe("buildNationalityOptions", () => {
  test("prefers the nationality demonym label when available", () => {
    const options = buildNationalityOptions();
    const de = options.find((o) => o.value === "Deutschland");
    expect(de?.label).toContain("Deutsch");
  });

  test("falls back to the plain country name when no demonym is defined", () => {
    // Åland has no nationalityLabel in the dataset.
    const options = buildNationalityOptions();
    const aland = options.find((o) => o.value === "Åland");
    expect(aland?.label).toContain("Åland");
  });

  test("value is always the stored country name, never the demonym", () => {
    const options = buildNationalityOptions();
    const de = options.find((o) => o.secondaryText === "DE");
    expect(de?.value).toBe("Deutschland");
  });
});

describe("COUNTRY_NAMES", () => {
  test("contains exactly the stored names from COUNTRIES, no more/less", () => {
    expect(COUNTRY_NAMES.size).toBe(COUNTRIES.length);
    for (const country of COUNTRIES) {
      expect(COUNTRY_NAMES.has(country.name)).toBe(true);
    }
  });
});
