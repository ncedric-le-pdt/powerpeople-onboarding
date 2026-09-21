import { describe, expect, test } from "vitest";
import { zvooveCandidateFullSchema } from "@/lib/zvoove/outbound/schemas/candidate-full";
import { updateCandidateV5RequestSchema } from "@/lib/zvoove/outbound/schemas/candidate-update-request";
import { updateEmployeeV3RequestSchema } from "@/lib/zvoove/outbound/schemas/employee-update-request";

// Regression tests for the T9.2 code-review fix round: candidate
// gender's real required/non-nullable contract, the Zvoove Iso2Code
// enum replacing a bare length(2) check, and desiredMaxTravelDistance's
// documented integer type. These test the schemas directly, independent
// of the mapping-layer tests, so a future regression on any of these
// three points fails here even if a mapping fixture happens to always
// supply a "nice" value.

const MINIMAL_CANDIDATE = {
  id: 300006125,
  officeId: 100,
  firstName: "Jasin",
  lastName: "Beispiel",
  gender: "Male" as const,
};

describe("zvooveCandidateFullSchema — gender", () => {
  test("a real response with gender present and valid parses successfully", () => {
    const result = zvooveCandidateFullSchema.safeParse(MINIMAL_CANDIDATE);
    expect(result.success).toBe(true);
  });

  test("a missing gender fails validation — the real CandidateDetailsV3Response.required includes gender", () => {
    const withoutGender = { id: 300006125, officeId: 100, firstName: "Jasin", lastName: "Beispiel" };
    const result = zvooveCandidateFullSchema.safeParse(withoutGender);
    expect(result.success).toBe(false);
  });

  test("a null gender fails validation — the real contract is non-nullable", () => {
    const result = zvooveCandidateFullSchema.safeParse({ ...MINIMAL_CANDIDATE, gender: null });
    expect(result.success).toBe(false);
  });

  test("a gender value outside the documented enum fails validation", () => {
    const result = zvooveCandidateFullSchema.safeParse({ ...MINIMAL_CANDIDATE, gender: "Unknown" });
    expect(result.success).toBe(false);
  });
});

describe("zvooveCandidateFullSchema — desiredMaxTravelDistance", () => {
  test("an integer value parses successfully", () => {
    const result = zvooveCandidateFullSchema.safeParse({ ...MINIMAL_CANDIDATE, desiredMaxTravelDistance: 50 });
    expect(result.success).toBe(true);
  });

  test("a fractional value is rejected — the real contract documents integer/int32", () => {
    const result = zvooveCandidateFullSchema.safeParse({ ...MINIMAL_CANDIDATE, desiredMaxTravelDistance: 50.5 });
    expect(result.success).toBe(false);
  });
});

describe("updateCandidateV5RequestSchema — desiredMaxTravelDistance", () => {
  test("an integer value parses successfully", () => {
    const result = updateCandidateV5RequestSchema.safeParse({ desiredMaxTravelDistance: 50 });
    expect(result.success).toBe(true);
  });

  test("a fractional value is rejected on the update request too", () => {
    const result = updateCandidateV5RequestSchema.safeParse({ desiredMaxTravelDistance: 50.5 });
    expect(result.success).toBe(false);
  });
});

describe("updateCandidateV5RequestSchema — Iso2Code country fields", () => {
  test.each(["citizenshipCountryCode", "birthCountryCode"] as const)(
    "%s accepts a real documented Iso2Code",
    (field) => {
      const result = updateCandidateV5RequestSchema.safeParse({ [field]: "DE" });
      expect(result.success).toBe(true);
    },
  );

  test.each(["citizenshipCountryCode", "birthCountryCode"] as const)(
    "%s rejects an arbitrary two-character value that isn't a real Iso2Code",
    (field) => {
      const result = updateCandidateV5RequestSchema.safeParse({ [field]: "ZZ" });
      expect(result.success).toBe(false);
    },
  );

  test("address.countryCode accepts a real documented Iso2Code", () => {
    const result = updateCandidateV5RequestSchema.safeParse({ address: { countryCode: "DE" } });
    expect(result.success).toBe(true);
  });

  test("address.countryCode rejects an arbitrary two-character value that isn't a real Iso2Code", () => {
    const result = updateCandidateV5RequestSchema.safeParse({ address: { countryCode: "ZZ" } });
    expect(result.success).toBe(false);
  });
});

describe("updateEmployeeV3RequestSchema — Iso2Code country fields", () => {
  const MINIMAL_EMPLOYEE = {
    officeId: 100,
    firstName: "Jasin",
    lastName: "Beispiel",
    gender: "Male" as const,
    unlimitedResidencePermit: true,
  };

  test.each(["citizenshipCountryCode", "birthCountryCode"] as const)(
    "%s accepts a real documented Iso2Code",
    (field) => {
      const result = updateEmployeeV3RequestSchema.safeParse({ ...MINIMAL_EMPLOYEE, [field]: "DE" });
      expect(result.success).toBe(true);
    },
  );

  test.each(["citizenshipCountryCode", "birthCountryCode"] as const)(
    "%s rejects an arbitrary two-character value that isn't a real Iso2Code",
    (field) => {
      const result = updateEmployeeV3RequestSchema.safeParse({ ...MINIMAL_EMPLOYEE, [field]: "ZZ" });
      expect(result.success).toBe(false);
    },
  );

  test("address.countryCode accepts a real documented Iso2Code", () => {
    const result = updateEmployeeV3RequestSchema.safeParse({ ...MINIMAL_EMPLOYEE, address: { countryCode: "DE" } });
    expect(result.success).toBe(true);
  });

  test("address.countryCode rejects an arbitrary two-character value that isn't a real Iso2Code", () => {
    const result = updateEmployeeV3RequestSchema.safeParse({ ...MINIMAL_EMPLOYEE, address: { countryCode: "ZZ" } });
    expect(result.success).toBe(false);
  });
});
