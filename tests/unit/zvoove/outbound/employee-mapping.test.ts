import { describe, test, expect, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { mapEmployeeToUpdateRequest } from "@/lib/zvoove/outbound/employee-mapping";
import type { ZvooveEmployeeFull } from "@/lib/zvoove/outbound/schemas/employee-full";
import type { CanonicalTargets } from "@/lib/zvoove/outbound/canonicalize";

function employee(overrides: Partial<ZvooveEmployeeFull> = {}): ZvooveEmployeeFull {
  return {
    id: 400000009,
    officeId: 100,
    firstName: "Jasin",
    lastName: "Beispiel",
    gender: "Male",
    candidateGuid: "3fe5585a-4ef8-b76e-b54c-d1b77cad46aa",
    status: "Employee",
    citizenshipCountryCode: "DE",
    birthCountryCode: "DE",
    jobName: "Software Developer",
    maritalStatus: null,
    birthName: null,
    title: null,
    letterSalutation: null,
    salutation: null,
    dispatcherId: "SD",
    externalPayrollEmployeeNumber: 300006125,
    entryDate: "2024-06-01",
    endTrialPeriod: null,
    unlimitedResidencePermit: true,
    email: "existing@example.invalid",
    iban: "DE12500105170648489890",
    birthDate: "1990-01-01",
    birthPlace: "Berlin",
    address: {
      addressId: 1,
      street: "Old Street",
      streetNumber: "1",
      zipCode: "80331",
      streetAddress: "Old Street 1",
      cityName: "Munich",
      countryCode: "DE",
      phone1: "089 000000",
      phone2: "089 111111",
      postalLicensePlate: "M",
    },
    ...overrides,
  };
}

const noTargets: CanonicalTargets = {};

describe("mapEmployeeToUpdateRequest — required preservation fields", () => {
  test("officeId/firstName/lastName/gender/unlimitedResidencePermit come from the fresh GET", () => {
    const result = mapEmployeeToUpdateRequest(employee(), noTargets);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request).toMatchObject({
        officeId: 100,
        firstName: "Jasin",
        lastName: "Beispiel",
        gender: "Male",
        unlimitedResidencePermit: true,
      });
    }
  });

  test("fails closed (mapping failure) when a required field is missing from the fresh GET", () => {
    const result = mapEmployeeToUpdateRequest(employee({ gender: null }), noTargets);
    expect(result).toEqual({ success: false, errorCode: "zvoove_mapping_failed" });
  });
});

describe("mapEmployeeToUpdateRequest — optional preservation", () => {
  test("preserves candidateGuid, status, entryDate, and other optional fields", () => {
    const result = mapEmployeeToUpdateRequest(employee(), noTargets);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request).toMatchObject({
        candidateGuid: "3fe5585a-4ef8-b76e-b54c-d1b77cad46aa",
        status: "Employee",
        citizenshipCountryCode: "DE",
        birthCountryCode: "DE",
        jobName: "Software Developer",
        dispatcherId: "SD",
        externalPayrollEmployeeNumber: 300006125,
        entryDate: "2024-06-01",
      });
    }
  });
});

describe("mapEmployeeToUpdateRequest — address", () => {
  test("response-only fields (addressId, street, streetNumber) never appear in the request", () => {
    const result = mapEmployeeToUpdateRequest(employee(), noTargets);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request.address).not.toHaveProperty("addressId");
      expect(result.request.address).not.toHaveProperty("street");
      expect(result.request.address).not.toHaveProperty("streetNumber");
      expect(result.request.address?.streetAddress).toBe("Old Street 1");
    }
  });
});

describe("mapEmployeeToUpdateRequest — omissions", () => {
  test("userId is never present anywhere in the constructed request", () => {
    const result = mapEmployeeToUpdateRequest(employee(), noTargets);
    expect(result.success).toBe(true);
    if (result.success) expect(result.request).not.toHaveProperty("userId");
  });

  test("dataProtectionConsentValidUntil is never present anywhere in the constructed request", () => {
    const result = mapEmployeeToUpdateRequest(employee(), noTargets);
    expect(result.success).toBe(true);
    if (result.success) expect(result.request).not.toHaveProperty("dataProtectionConsentValidUntil");
  });

  test("workPermitDate is never sent for employee, even if somehow present in targets", () => {
    const targets = { workPermitDate: "2031-01-01" } as CanonicalTargets;
    const result = mapEmployeeToUpdateRequest(employee(), targets);
    expect(result.success).toBe(true);
    if (result.success) expect(result.request).not.toHaveProperty("workPermitDate");
  });
});

describe("mapEmployeeToUpdateRequest — PP overlays", () => {
  test("blank PP values preserve the existing Zvoove values", () => {
    const result = mapEmployeeToUpdateRequest(employee(), noTargets);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request.birthDate).toBe("1990-01-01");
      expect(result.request.email).toBe("existing@example.invalid");
    }
  });

  test("non-empty PP targets overlay birthDate/birthPlace/email/iban", () => {
    const targets: CanonicalTargets = {
      birthDate: "1995-05-05",
      birthPlace: "Hamburg",
      email: "new@example.invalid",
      iban: "DE89370400440532013000",
    };
    const result = mapEmployeeToUpdateRequest(employee(), targets);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request.birthDate).toBe("1995-05-05");
      expect(result.request.birthPlace).toBe("Hamburg");
      expect(result.request.email).toBe("new@example.invalid");
      expect(result.request.iban).toBe("DE89370400440532013000");
    }
  });
});

describe("mapEmployeeToUpdateRequest — personal field overlays", () => {
  test("PP targets overlay birthCountryCode/citizenshipCountryCode/gender/maritalStatus", () => {
    const result = mapEmployeeToUpdateRequest(
      employee({ birthCountryCode: "AT", citizenshipCountryCode: "AT", gender: "Indefinite", maritalStatus: null }),
      { birthCountryCode: "DE", citizenshipCountryCode: "DE", gender: "Male", maritalStatus: "Married" },
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request).toMatchObject({
        birthCountryCode: "DE",
        citizenshipCountryCode: "DE",
        gender: "Male",
        maritalStatus: "Married",
      });
    }
  });

  test("without a PP target the existing Zvoove values are preserved", () => {
    const result = mapEmployeeToUpdateRequest(employee({ gender: "Diverse", maritalStatus: "NotMarried" }), noTargets);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request).toMatchObject({ gender: "Diverse", maritalStatus: "NotMarried", birthCountryCode: "DE", citizenshipCountryCode: "DE" });
    }
  });

  test("a PP gender target satisfies the required gender even when the fresh GET has none", () => {
    const result = mapEmployeeToUpdateRequest(employee({ gender: null }), { gender: "Female" });
    expect(result.success).toBe(true);
    if (result.success) expect(result.request.gender).toBe("Female");
  });

  test("a preserved non-enum Zvoove gender still fails closed at request validation", () => {
    const result = mapEmployeeToUpdateRequest(employee({ gender: "Unbekannt" }), noTargets);
    expect(result).toEqual({ success: false, errorCode: "zvoove_validation_failed" });
  });

  test("current values include the four personal fields for the no-op comparison", () => {
    const result = mapEmployeeToUpdateRequest(employee({ maritalStatus: "Married" }), noTargets);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.current).toMatchObject({ birthCountryCode: "DE", citizenshipCountryCode: "DE", gender: "Male", maritalStatus: "Married" });
    }
  });
});

describe("mapEmployeeToUpdateRequest — salutation (Anrede, Ticket #79)", () => {
  test("Herr target writes salutation Mr and leaves letterSalutation and gender untouched", () => {
    const result = mapEmployeeToUpdateRequest(
      employee({ salutation: "Mrs", letterSalutation: "Sehr geehrte Frau Musterfrau", gender: "Female" }),
      { salutation: "Mr" },
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request).toMatchObject({
        salutation: "Mr",
        letterSalutation: "Sehr geehrte Frau Musterfrau",
        gender: "Female",
      });
    }
  });

  test("Frau target writes salutation Mrs", () => {
    const result = mapEmployeeToUpdateRequest(employee({ salutation: null }), { salutation: "Mrs" });
    expect(result.success).toBe(true);
    if (result.success) expect(result.request).toMatchObject({ salutation: "Mrs" });
  });

  test("no salutation target (historical NULL Anrede) preserves the existing Zvoove salutation", () => {
    const result = mapEmployeeToUpdateRequest(employee({ salutation: "Mrs" }), {});
    expect(result.success).toBe(true);
    if (result.success) expect(result.request).toMatchObject({ salutation: "Mrs" });
  });

  test("no salutation target and none in Zvoove: nothing is invented", () => {
    const result = mapEmployeeToUpdateRequest(employee({ salutation: null }), {});
    expect(result.success).toBe(true);
    if (result.success) expect(result.request).not.toHaveProperty("salutation");
  });

  test("current values expose the existing salutation for verification", () => {
    const result = mapEmployeeToUpdateRequest(employee({ salutation: "Mr" }), {});
    expect(result.success).toBe(true);
    if (result.success) expect(result.current).toMatchObject({ salutation: "Mr" });
  });
});
