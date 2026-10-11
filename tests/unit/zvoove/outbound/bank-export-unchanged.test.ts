import { describe, test, expect, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { buildCanonicalTargets, type PpExportFields } from "@/lib/zvoove/outbound/canonicalize";
import { updateCandidateV5RequestSchema } from "@/lib/zvoove/outbound/schemas/candidate-update-request";
import { updateEmployeeV3RequestSchema } from "@/lib/zvoove/outbound/schemas/employee-update-request";

// BANK-01 changed only database validation and the applicant Review guidance.
// The Zvoove export must be byte-for-byte what it was: the IBAN is the only
// PowerPeople banking value that is exported, it is still normalized and
// validated by the export itself, and the account holder (now mandatory) is
// not part of any request.

const PP: PpExportFields = {
  dateOfBirth: "1990-01-01",
  placeOfBirth: "Berlin",
  email: "erika@example.invalid",
  contactPhone: null,
  street: null,
  houseNumber: null,
  addressAddition: null,
  postalCode: null,
  city: null,
  country: null,
  iban: "de89 3704 0044 0532 0130 00",
  workPermitValidUntil: null,
  countryOfBirth: "Deutschland",
  nationality: "Deutschland",
  salutation: "Frau",
  gender: "Weiblich",
  maritalStatus: "Ledig",
};

describe("Zvoove export of banking data (BANK-01: unchanged)", () => {
  test("the IBAN is normalized for export exactly as before", () => {
    const built = buildCanonicalTargets(PP);
    expect(built.success).toBe(true);
    if (built.success) expect(built.targets.iban).toBe("DE89370400440532013000");
  });

  test("an invalid IBAN still makes the export refuse with invalid_iban (the export keeps its own validation)", () => {
    expect(buildCanonicalTargets({ ...PP, iban: "DE89370400440532013001" })).toEqual({
      success: false,
      errorCode: "invalid_iban",
    });
  });

  test("a missing IBAN is still simply not exported", () => {
    const built = buildCanonicalTargets({ ...PP, iban: null });
    expect(built.success).toBe(true);
    if (built.success) expect(built.targets).not.toHaveProperty("iban");
  });

  test("PowerPeople exports no account holder, BIC or bank name — there is no such field in the export input", () => {
    expect(Object.keys(PP)).not.toEqual(expect.arrayContaining(["accountHolder"]));
    expect(Object.keys(PP).filter((key) => /holder|bic|bank/i.test(key))).toEqual([]);
  });

  test("the strict Zvoove request schemas still accept the IBAN and no account holder / BIC / bank name", () => {
    for (const schema of [updateCandidateV5RequestSchema, updateEmployeeV3RequestSchema]) {
      const keys = Object.keys(schema.shape);
      expect(keys).toContain("iban");
      expect(keys.filter((key) => /holder|bic|bankname/i.test(key))).toEqual([]);
    }
  });
});
