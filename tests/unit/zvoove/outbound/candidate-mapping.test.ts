import { describe, test, expect, vi } from "vitest";

// "server-only" throws unconditionally outside a Next.js server bundle —
// neutralized the same way every other server-only unit test in this
// project does (see e.g. tests/unit/zvoove/employee-service.test.ts).
vi.mock("server-only", () => ({}));

import { mapCandidateToUpdateRequest } from "@/lib/zvoove/outbound/candidate-mapping";
import type { ZvooveCandidateFull } from "@/lib/zvoove/outbound/schemas/candidate-full";
import type { CanonicalTargets } from "@/lib/zvoove/outbound/canonicalize";

function candidate(overrides: Partial<ZvooveCandidateFull> = {}): ZvooveCandidateFull {
  return {
    id: 300006125,
    officeId: 100,
    firstName: "Jasin",
    lastName: "Beispiel",
    middleName: null,
    gender: "Male",
    candidateGuid: "f106dfbb-7527-4039-b271-ac5850055dc1",
    dispatcherId: "SD",
    citizenshipCountryCode: "DE",
    birthCountryCode: "DE",
    jobName: "Software Developer",
    maritalStatus: null,
    birthName: null,
    title: null,
    letterSalutation: null,
    salutation: null,
    noticePeriod: "3 months",
    externalPayrollEmployeeNumber: 300006125,
    entryDate: null,
    exitDate: null,
    endTrialPeriod: null,
    applicationDate: "2024-01-01",
    expectedSalary: null,
    desiredMaxTravelDistance: null,
    unlimitedResidencePermit: false,
    appliedAs: "Software Developer",
    bankKey: "901",
    preferredLanguage: "deutsch",
    email: "existing@example.invalid",
    iban: "DE12500105170648489890",
    birthDate: "1990-01-01",
    birthPlace: "Berlin",
    workPermitDate: null,
    careerHistory: "First entry: 01.09.2019",
    address: {
      addressId: "1",
      zipCode: "80331",
      streetAddress: "Old Street 1",
      cityName: "Munich",
      countryCode: "DE",
      phone1: "089 000000",
      phone2: "089 111111",
      postalLicensePlate: "M",
    },
    sourceOfSupply: { id: 1, dbId: 1 },
    mobility: { id: 2, dbId: 1 },
    idDocument: { number: "T220001293", issueDate: "2020-01-15", issuer: "Stadt Berlin", validUntil: "2030-01-14" },
    disabilities: {
      validFrom: "2024-01-01",
      validTo: "2025-12-31",
      walkingDisability: false,
      visualImpairment: false,
      hearingImpairment: false,
      degreeOfDisability: 30,
      disabilityEmploymentQuota: 1.5,
      severelyDisabled: true,
      certificateValidFrom: "2024-01-01",
      certificateValidTo: "2025-12-31",
      certificateId: "ABC123",
      issuingAuthority: "City Health Office",
      placeOfAuthority: "Berlin",
    },
    privacySettings: [{ id: 12345, dbId: 1, validTo: "2025-12-31", consent: true, operatorId: "ADMIN" }],
    ...overrides,
  };
}

const noTargets: CanonicalTargets = {};

describe("mapCandidateToUpdateRequest — explicit preservation", () => {
  test("preserves every documented preserve-only field verbatim", () => {
    const result = mapCandidateToUpdateRequest(candidate(), noTargets);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.request).toMatchObject({
      officeId: 100,
      firstName: "Jasin",
      lastName: "Beispiel",
      gender: "Male",
      candidateGuid: "f106dfbb-7527-4039-b271-ac5850055dc1",
      dispatcherId: "SD",
      citizenshipCountryCode: "DE",
      birthCountryCode: "DE",
      jobName: "Software Developer",
      noticePeriod: "3 months",
      externalPayrollEmployeeNumber: 300006125,
      applicationDate: "2024-01-01",
      unlimitedResidencePermit: false,
      appliedAs: "Software Developer",
      bankKey: "901",
      preferredLanguage: "deutsch",
      careerHistory: "First entry: 01.09.2019",
    });
  });

  test("careerHistory is preserved as a plain scalar string", () => {
    const result = mapCandidateToUpdateRequest(candidate({ careerHistory: "Some history" }), noTargets);
    expect(result.success).toBe(true);
    if (result.success) expect(result.request.careerHistory).toBe("Some history");
  });

  test("sourceOfSupply/mobility are copied as explicit {id, dbId} pairs", () => {
    const result = mapCandidateToUpdateRequest(candidate(), noTargets);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request.sourceOfSupply).toEqual({ id: 1, dbId: 1 });
      expect(result.request.mobility).toEqual({ id: 2, dbId: 1 });
    }
  });

  test("idDocument is copied via explicit field mapping", () => {
    const result = mapCandidateToUpdateRequest(candidate(), noTargets);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request.idDocument).toEqual({
        number: "T220001293",
        issueDate: "2020-01-15",
        issuer: "Stadt Berlin",
        validUntil: "2030-01-14",
      });
    }
  });

  test("disabilities is copied via explicit field mapping", () => {
    const result = mapCandidateToUpdateRequest(candidate(), noTargets);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request.disabilities).toMatchObject({
        validFrom: "2024-01-01",
        walkingDisability: false,
        visualImpairment: false,
        hearingImpairment: false,
        severelyDisabled: true,
      });
    }
  });

  test("response-only address field (addressId) never appears in the request", () => {
    const result = mapCandidateToUpdateRequest(candidate(), noTargets);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request.address).not.toHaveProperty("addressId");
    }
  });

  test("userId is never present anywhere in the constructed request", () => {
    const result = mapCandidateToUpdateRequest(candidate(), noTargets);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request).not.toHaveProperty("userId");
    }
  });
});

describe("mapCandidateToUpdateRequest — privacySettings", () => {
  test("fully representable privacySettings is mapped item by item", () => {
    const result = mapCandidateToUpdateRequest(candidate(), noTargets);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request.privacySettings).toEqual([{ id: 12345, dbId: 1, consent: true, validTo: "2025-12-31", operatorId: "ADMIN" }]);
    }
  });

  test("any item with a null validTo omits the ENTIRE top-level property", () => {
    const result = mapCandidateToUpdateRequest(
      candidate({ privacySettings: [{ id: 1, dbId: 1, validTo: null, consent: true, operatorId: "ADMIN" }] }),
      noTargets,
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request).not.toHaveProperty("privacySettings");
    }
  });

  test("a mix of representable and unrepresentable items still omits the whole property", () => {
    const result = mapCandidateToUpdateRequest(
      candidate({
        privacySettings: [
          { id: 1, dbId: 1, validTo: "2025-01-01", consent: true, operatorId: "ADMIN" },
          { id: 2, dbId: 1, validTo: null, consent: false, operatorId: null },
        ],
      }),
      noTargets,
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request).not.toHaveProperty("privacySettings");
    }
  });

  test("no privacySettings on GET means none on the request", () => {
    const result = mapCandidateToUpdateRequest(candidate({ privacySettings: null }), noTargets);
    expect(result.success).toBe(true);
    if (result.success) expect(result.request).not.toHaveProperty("privacySettings");
  });
});

describe("mapCandidateToUpdateRequest — PP overlays", () => {
  test("blank PP values preserve the existing Zvoove values", () => {
    const result = mapCandidateToUpdateRequest(candidate(), noTargets);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request.birthDate).toBe("1990-01-01");
      expect(result.request.birthPlace).toBe("Berlin");
      expect(result.request.email).toBe("existing@example.invalid");
      expect(result.request.iban).toBe("DE12500105170648489890");
    }
  });

  test("non-empty PP targets overlay the corresponding fields", () => {
    const targets: CanonicalTargets = {
      birthDate: "1995-05-05",
      birthPlace: "Hamburg",
      email: "new@example.invalid",
      iban: "DE89370400440532013000",
      workPermitDate: "2030-01-01",
    };
    const result = mapCandidateToUpdateRequest(candidate(), targets);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request.birthDate).toBe("1995-05-05");
      expect(result.request.birthPlace).toBe("Hamburg");
      expect(result.request.email).toBe("new@example.invalid");
      expect(result.request.iban).toBe("DE89370400440532013000");
      expect(result.request.workPermitDate).toBe("2030-01-01");
    }
  });

  test("workPermitDate overlay is supported for candidate", () => {
    const result = mapCandidateToUpdateRequest(candidate({ workPermitDate: null }), { workPermitDate: "2031-06-01" });
    expect(result.success).toBe(true);
    if (result.success) expect(result.request.workPermitDate).toBe("2031-06-01");
  });
});
