import { describe, expect, test } from "vitest";
import { zvooveCandidateFullSchema } from "@/lib/zvoove/outbound/schemas/candidate-full";
import { updateCandidateV5RequestSchema } from "@/lib/zvoove/outbound/schemas/candidate-update-request";
import { updateEmployeeV3RequestSchema } from "@/lib/zvoove/outbound/schemas/employee-update-request";
import { zvooveEmployeeFullSchema } from "@/lib/zvoove/outbound/schemas/employee-full";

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

describe("zvooveCandidateFullSchema — address.addressId", () => {
  // Ticket T10.2: a live read-only sample of 4 real candidate resources
  // across two different offices returned addressId as a non-empty
  // digit-only string in every case — the schema's original
  // number().int() assumption was demonstrably incompatible with the
  // real API. addressId is response-only, never read by application
  // logic, and structurally excluded from the candidate PUT request
  // (see candidate-mapping.test.ts's own dedicated assertion) — this
  // block tests only the read-side acceptance/rejection shape.
  test("a digit-only string addressId parses successfully", () => {
    const result = zvooveCandidateFullSchema.safeParse({
      ...MINIMAL_CANDIDATE,
      address: { addressId: "123456789" },
    });
    expect(result.success).toBe(true);
  });

  test("a null addressId parses successfully — contract-supported nullability", () => {
    const result = zvooveCandidateFullSchema.safeParse({
      ...MINIMAL_CANDIDATE,
      address: { addressId: null },
    });
    expect(result.success).toBe(true);
  });

  test("an absent addressId parses successfully — contract-supported optionality", () => {
    const result = zvooveCandidateFullSchema.safeParse({
      ...MINIMAL_CANDIDATE,
      address: { zipCode: "68159" },
    });
    expect(result.success).toBe(true);
  });

  test("a numeric addressId is rejected — the live API never returns this shape", () => {
    const result = zvooveCandidateFullSchema.safeParse({
      ...MINIMAL_CANDIDATE,
      address: { addressId: 123456789 },
    });
    expect(result.success).toBe(false);
  });

  test("an alphabetic/non-digit string addressId is rejected", () => {
    const result = zvooveCandidateFullSchema.safeParse({
      ...MINIMAL_CANDIDATE,
      address: { addressId: "abc123" },
    });
    expect(result.success).toBe(false);
  });

  test("an empty string addressId is rejected", () => {
    const result = zvooveCandidateFullSchema.safeParse({
      ...MINIMAL_CANDIDATE,
      address: { addressId: "" },
    });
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

// P0-A1: MaritalStatus is the contract's closed enum
// (NotMarried/Married/Unknown), not arbitrary text. Requests never carry
// null (PP omits the property to preserve); responses may be null (live
// candidates with no Familienstand set).
describe("maritalStatus — official MaritalStatus enum", () => {
  const OFFICIAL = ["NotMarried", "Married", "Unknown"] as const;
  const INVALID = ["Ledig", "ledig", "single", "Single", "Divorced", ""];
  const MINIMAL_EMPLOYEE_REQUEST = { officeId: 100, firstName: "Jasin", lastName: "Beispiel", gender: "Male" as const, unlimitedResidencePermit: true };
  const MINIMAL_EMPLOYEE_RESPONSE = { id: 400000009, officeId: 100, firstName: "Jasin", lastName: "Beispiel" };

  test.each(OFFICIAL)("candidate request accepts %s", (value) => {
    expect(updateCandidateV5RequestSchema.safeParse({ maritalStatus: value }).success).toBe(true);
  });

  test.each([...INVALID, null])("candidate request rejects %s", (value) => {
    expect(updateCandidateV5RequestSchema.safeParse({ maritalStatus: value }).success).toBe(false);
  });

  test.each(OFFICIAL)("employee request accepts %s", (value) => {
    expect(updateEmployeeV3RequestSchema.safeParse({ ...MINIMAL_EMPLOYEE_REQUEST, maritalStatus: value }).success).toBe(true);
  });

  test.each([...INVALID, null])("employee request rejects %s", (value) => {
    expect(updateEmployeeV3RequestSchema.safeParse({ ...MINIMAL_EMPLOYEE_REQUEST, maritalStatus: value }).success).toBe(false);
  });

  test.each([...OFFICIAL, null, undefined])("candidate response accepts %s", (value) => {
    expect(zvooveCandidateFullSchema.safeParse({ ...MINIMAL_CANDIDATE, maritalStatus: value }).success).toBe(true);
  });

  test.each(INVALID)("candidate response rejects %s", (value) => {
    expect(zvooveCandidateFullSchema.safeParse({ ...MINIMAL_CANDIDATE, maritalStatus: value }).success).toBe(false);
  });

  test.each([...OFFICIAL, null, undefined])("employee response accepts %s", (value) => {
    expect(zvooveEmployeeFullSchema.safeParse({ ...MINIMAL_EMPLOYEE_RESPONSE, maritalStatus: value }).success).toBe(true);
  });

  test.each(INVALID)("employee response rejects %s", (value) => {
    expect(zvooveEmployeeFullSchema.safeParse({ ...MINIMAL_EMPLOYEE_RESPONSE, maritalStatus: value }).success).toBe(false);
  });
});
