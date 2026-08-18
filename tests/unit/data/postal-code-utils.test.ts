import { describe, expect, test } from "vitest";
import {
  isKnownGermanPostalCode,
  isWellFormedGermanPostalCode,
  lookupGermanPostalCodeCities,
} from "@/lib/data/postal-code-utils";

describe("isWellFormedGermanPostalCode", () => {
  test.each(["67547", "10115", "01067"])("accepts %s (exactly 5 digits)", (value) => {
    expect(isWellFormedGermanPostalCode(value)).toBe(true);
  });

  test.each(["1234", "123456", "abcde", "1234a", "", "67 547"])("rejects %s", (value) => {
    expect(isWellFormedGermanPostalCode(value)).toBe(false);
  });
});

describe("lookupGermanPostalCodeCities", () => {
  test("resolves a known single-locality PLZ to its city", () => {
    expect(lookupGermanPostalCodeCities("67547")).toEqual(["Worms"]);
  });

  test("resolves a known multi-locality PLZ to every locality, never picking just one", () => {
    const cities = lookupGermanPostalCodeCities("01454");
    expect(cities).toEqual(["Großerkmannsdorf", "Radeberg", "Ullersdorf", "Wachau"]);
  });

  test("returns null for a syntactically valid but nonexistent PLZ", () => {
    expect(lookupGermanPostalCodeCities("00000")).toBeNull();
  });

  test("returns null for a malformed PLZ rather than throwing", () => {
    expect(lookupGermanPostalCodeCities("not-a-plz")).toBeNull();
    expect(lookupGermanPostalCodeCities("1234")).toBeNull();
  });

  test("leading-zero postal codes resolve correctly (never truncated to a shorter number)", () => {
    expect(lookupGermanPostalCodeCities("01067")).toEqual(["Dresden"]);
  });
});

describe("isKnownGermanPostalCode", () => {
  test("true for a real postal code", () => {
    expect(isKnownGermanPostalCode("67547")).toBe(true);
  });

  test("false for a nonexistent postal code", () => {
    expect(isKnownGermanPostalCode("00000")).toBe(false);
  });

  test("false for a malformed postal code", () => {
    expect(isKnownGermanPostalCode("1234")).toBe(false);
  });
});
