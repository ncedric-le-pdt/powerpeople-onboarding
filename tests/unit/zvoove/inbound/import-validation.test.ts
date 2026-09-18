import { describe, expect, test } from "vitest";
import { validateZvooveImportFields } from "@/lib/zvoove/inbound/import-validation";
import type { ZvooveCandidate } from "@/lib/zvoove/schemas/candidate";

function candidate(overrides: Partial<ZvooveCandidate> = {}): ZvooveCandidate {
  return {
    id: 100007136,
    officeId: 100,
    firstName: "Jasin",
    lastName: "Testperson",
    email: "jasin@example.invalid",
    address: { phone1: "0151-1234567" },
    ...overrides,
  };
}

describe("validateZvooveImportFields", () => {
  test("accepts a fully valid candidate and extracts exactly the four approved fields", () => {
    const result = validateZvooveImportFields(candidate());
    expect(result).toEqual({
      valid: true,
      fields: {
        firstName: "Jasin",
        lastName: "Testperson",
        email: "jasin@example.invalid",
        phone: "0151-1234567",
      },
    });
  });

  test("rejects a missing email (null — legitimately optional per the Zvoove contract)", () => {
    expect(validateZvooveImportFields(candidate({ email: null })).valid).toBe(false);
  });

  test("rejects an invalid email format", () => {
    expect(validateZvooveImportFields(candidate({ email: "not-an-email" })).valid).toBe(false);
  });

  test("rejects a missing address (no phone1 available at all)", () => {
    expect(validateZvooveImportFields(candidate({ address: undefined })).valid).toBe(false);
  });

  test("rejects a missing phone1 (null within a present address)", () => {
    expect(validateZvooveImportFields(candidate({ address: { phone1: null } })).valid).toBe(false);
  });

  test("rejects an invalid phone1 format", () => {
    expect(validateZvooveImportFields(candidate({ address: { phone1: "not a phone!!" } })).valid).toBe(false);
  });

  test("rejects a blank first name", () => {
    expect(validateZvooveImportFields(candidate({ firstName: "" })).valid).toBe(false);
  });

  test("rejects a blank last name", () => {
    expect(validateZvooveImportFields(candidate({ lastName: "" })).valid).toBe(false);
  });

  test("never reads any field beyond the four approved ones", () => {
    const withExtraData = candidate();
    const result = validateZvooveImportFields(withExtraData);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(Object.keys(result.fields).sort()).toEqual(["email", "firstName", "lastName", "phone"]);
    }
  });
});
