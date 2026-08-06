import { describe, expect, test } from "vitest";
import { isValidTaxId, normalizeTaxId } from "@/lib/utils/tax-id";

describe("normalizeTaxId", () => {
  test("trims and strips internal whitespace", () => {
    expect(normalizeTaxId("  860 957 427 19  ")).toBe("86095742719");
  });

  test("whitespace-only input normalizes to empty string", () => {
    expect(normalizeTaxId("   ")).toBe("");
  });
});

describe("isValidTaxId", () => {
  test("accepts a valid Steuer-ID (Mod 11,10 checksum)", () => {
    expect(isValidTaxId("86095742719")).toBe(true);
  });

  test("accepts a second, independently valid Steuer-ID", () => {
    expect(isValidTaxId("65929970489")).toBe(true);
  });

  test("accepts a Steuer-ID that exercises the Mod 11,10 sum===0 carry case", () => {
    // "10000000000" drives the intermediate `sum` to exactly 0 at least
    // once during computeCheckDigit's loop, which must be corrected to
    // 10 per the ISO/IEC 7064 procedure — this specific carry branch is
    // otherwise never hit by an arbitrary valid test ID.
    expect(isValidTaxId("10000000000")).toBe(true);
  });

  test("rejects a checksum-invalid Steuer-ID (single mutated digit)", () => {
    expect(isValidTaxId("86095742718")).toBe(false);
  });

  test("rejects input that is not 11 digits long", () => {
    expect(isValidTaxId("8609574271")).toBe(false);
  });

  test("rejects non-digit characters", () => {
    expect(isValidTaxId("8609574271A")).toBe(false);
  });

  test("rejects empty string", () => {
    expect(isValidTaxId("")).toBe(false);
  });
});
