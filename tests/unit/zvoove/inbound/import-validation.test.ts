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
  test("accepts a fully valid candidate and extracts firstName/lastName/email/phone", () => {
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

  describe("phone (Ticket 2–5): genuinely optional, never blocks import", () => {
    test("a missing address (no phone1 at all) still imports, with phone: null", () => {
      const result = validateZvooveImportFields(candidate({ address: undefined }));
      expect(result).toEqual({
        valid: true,
        fields: { firstName: "Jasin", lastName: "Testperson", email: "jasin@example.invalid", phone: null },
      });
    });

    test("a null phone1 within a present address still imports, with phone: null", () => {
      const result = validateZvooveImportFields(candidate({ address: { phone1: null } }));
      expect(result.valid).toBe(true);
      if (result.valid) expect(result.fields.phone).toBeNull();
    });

    test("an unusual phone1 format is still stored verbatim, never blocked or rejected", () => {
      const result = validateZvooveImportFields(candidate({ address: { phone1: "not a phone!!" } }));
      expect(result.valid).toBe(true);
      if (result.valid) expect(result.fields.phone).toBe("not a phone!!");
    });

    test("a blank phone1 (whitespace only) normalizes to null, never an empty string", () => {
      const result = validateZvooveImportFields(candidate({ address: { phone1: "   " } }));
      expect(result.valid).toBe(true);
      if (result.valid) expect(result.fields.phone).toBeNull();
    });

    test("never produces a placeholder phone value such as '-' or 'unknown' — a genuine null instead", () => {
      const result = validateZvooveImportFields(candidate({ address: undefined }));
      expect(result.valid).toBe(true);
      if (result.valid) {
        expect(result.fields.phone).toBeNull();
      }
    });
  });

  describe("email: the one field that gates automatic import, reported as its own reason", () => {
    test("a missing email (null) is reported as email_missing, not data_incomplete", () => {
      expect(validateZvooveImportFields(candidate({ email: null }))).toEqual({
        valid: false,
        reason: "email_missing",
      });
    });

    test("an invalid email format is reported as email_missing", () => {
      expect(validateZvooveImportFields(candidate({ email: "not-an-email" }))).toEqual({
        valid: false,
        reason: "email_missing",
      });
    });
  });

  describe("name: still a genuine, defensive data_incomplete condition", () => {
    test("a blank first name is reported as data_incomplete", () => {
      expect(validateZvooveImportFields(candidate({ firstName: "" }))).toEqual({
        valid: false,
        reason: "data_incomplete",
      });
    });

    test("a blank last name is reported as data_incomplete", () => {
      expect(validateZvooveImportFields(candidate({ lastName: "" }))).toEqual({
        valid: false,
        reason: "data_incomplete",
      });
    });
  });

  test("never reads externalPayrollEmployeeNumber, date of birth, or address fields beyond phone1", () => {
    const result = validateZvooveImportFields(candidate());
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(Object.keys(result.fields).sort()).toEqual(["email", "firstName", "lastName", "phone"]);
    }
  });
});
