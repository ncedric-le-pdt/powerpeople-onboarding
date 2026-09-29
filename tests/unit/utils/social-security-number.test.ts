import { describe, expect, test } from "vitest";
import {
  isValidSocialSecurityNumber,
  normalizeSocialSecurityNumber,
} from "@/lib/utils/social-security-number";

// Check digits below were computed by hand from § 2 Abs. 6 VKVV (letter
// -> two-digit alphabet position, weights 2,1,2,5,7,1,2,1,2,1,2,1, digit
// sums of the products, total mod 10). 65170839J003 is also the widely
// published reference example of that procedure.
const VALID_COMPACT = "65170839J003";

describe("normalizeSocialSecurityNumber", () => {
  test("leaves an already-compact value unchanged", () => {
    expect(normalizeSocialSecurityNumber(VALID_COMPACT)).toBe(VALID_COMPACT);
  });

  test("trims and strips internal whitespace", () => {
    expect(normalizeSocialSecurityNumber("  65 170839 J 003  ")).toBe(VALID_COMPACT);
  });

  test("uppercases a lowercase letter", () => {
    expect(normalizeSocialSecurityNumber("65170839j003")).toBe(VALID_COMPACT);
  });

  test("whitespace-only input normalizes to empty string", () => {
    expect(normalizeSocialSecurityNumber("   ")).toBe("");
  });

  test("empty input stays empty", () => {
    expect(normalizeSocialSecurityNumber("")).toBe("");
  });
});

describe("isValidSocialSecurityNumber", () => {
  test("accepts a valid compact value", () => {
    expect(isValidSocialSecurityNumber(VALID_COMPACT)).toBe(true);
  });

  test("accepts other independently valid values (letters A, C, Z)", () => {
    expect(isValidSocialSecurityNumber("12123456A126")).toBe(true);
    expect(isValidSocialSecurityNumber("15070649C103")).toBe(true);
    expect(isValidSocialSecurityNumber("53270380Z994")).toBe(true);
  });

  test("accepts a value with spaces or lowercase once normalized", () => {
    expect(isValidSocialSecurityNumber(normalizeSocialSecurityNumber("65 170839 J 003"))).toBe(true);
    expect(isValidSocialSecurityNumber(normalizeSocialSecurityNumber("65170839j003"))).toBe(true);
  });

  test("does not validate the embedded birth date as a calendar date", () => {
    // 53.27.80 is not a real date — § 2 VKVV allows the date part to
    // deviate, so only structure and check digit are enforced.
    expect(isValidSocialSecurityNumber("53270380Z994")).toBe(true);
  });

  test("rejects a wrong check digit (single mutated digit)", () => {
    expect(isValidSocialSecurityNumber("65170839J004")).toBe(false);
  });

  test("rejects a wrong check digit caused by a different letter", () => {
    expect(isValidSocialSecurityNumber("65170839K003")).toBe(false);
  });

  test("rejects the wrong length", () => {
    expect(isValidSocialSecurityNumber("65170839J03")).toBe(false);
    expect(isValidSocialSecurityNumber("65170839J0031")).toBe(false);
  });

  test("rejects a missing letter", () => {
    expect(isValidSocialSecurityNumber("651708390003")).toBe(false);
  });

  test("rejects a letter in the wrong position", () => {
    expect(isValidSocialSecurityNumber("6517083J9003")).toBe(false);
  });

  test("rejects a lowercase letter (callers must normalize first)", () => {
    expect(isValidSocialSecurityNumber("65170839j003")).toBe(false);
  });

  test("rejects non-ASCII letters and separators", () => {
    expect(isValidSocialSecurityNumber("65170839Ä003")).toBe(false);
    expect(isValidSocialSecurityNumber("65-170839-J003")).toBe(false);
  });

  test("rejects empty string", () => {
    expect(isValidSocialSecurityNumber("")).toBe(false);
  });
});
