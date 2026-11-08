import { describe, test, expect, vi } from "vitest";

// "server-only" throws unconditionally outside a Next.js server bundle —
// neutralized the same way every other server-only unit test in this
// project does (see e.g. tests/unit/zvoove/employee-service.test.ts).
vi.mock("server-only", () => ({}));

import { mapCandidateToUpdateRequest } from "@/lib/zvoove/outbound/candidate-mapping";
import type { ZvooveCandidateFull } from "@/lib/zvoove/outbound/schemas/candidate-full";
import { buildCanonicalTargets, type CanonicalTargets, type PpExportFields } from "@/lib/zvoove/outbound/canonicalize";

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

describe("mapCandidateToUpdateRequest — personal field overlays", () => {
  test("PP targets overlay birthCountryCode/citizenshipCountryCode/gender/maritalStatus", () => {
    const result = mapCandidateToUpdateRequest(
      candidate({ birthCountryCode: "AT", citizenshipCountryCode: "AT", gender: "Indefinite", maritalStatus: "Married" }),
      { birthCountryCode: "DE", citizenshipCountryCode: "DE", gender: "Female", maritalStatus: "NotMarried" },
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request).toMatchObject({
        birthCountryCode: "DE",
        citizenshipCountryCode: "DE",
        gender: "Female",
        maritalStatus: "NotMarried",
      });
    }
  });

  test("without a PP target the existing Zvoove values are preserved", () => {
    const result = mapCandidateToUpdateRequest(
      candidate({ birthCountryCode: "AT", citizenshipCountryCode: "PL", gender: "Female", maritalStatus: "Married" }),
      noTargets,
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request).toMatchObject({
        birthCountryCode: "AT",
        citizenshipCountryCode: "PL",
        gender: "Female",
        maritalStatus: "Married",
      });
    }
  });

  test("null Zvoove values without a PP target are omitted, never sent as null", () => {
    const result = mapCandidateToUpdateRequest(
      candidate({ birthCountryCode: null, citizenshipCountryCode: null, maritalStatus: null }),
      noTargets,
    );
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request).not.toHaveProperty("birthCountryCode");
      expect(result.request).not.toHaveProperty("citizenshipCountryCode");
      expect(result.request).not.toHaveProperty("maritalStatus");
    }
  });

  test("current values include the four personal fields for the no-op comparison", () => {
    const result = mapCandidateToUpdateRequest(candidate({ maritalStatus: "Married" }), noTargets);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.current).toMatchObject({ birthCountryCode: "DE", citizenshipCountryCode: "DE", gender: "Male", maritalStatus: "Married" });
    }
  });
});

describe("mapCandidateToUpdateRequest — production-shaped regression (candidate 100007164)", () => {
  const ppProfile: PpExportFields = {
    dateOfBirth: "2000-08-05",
    placeOfBirth: null,
    email: "",
    contactPhone: null,
    street: null,
    houseNumber: null,
    addressAddition: null,
    postalCode: null,
    city: null,
    country: null,
    iban: null,
    workPermitValidUntil: null,
    countryOfBirth: "Deutschland",
    nationality: "Deutschland",
    salutation: null,
    gender: "Männlich",
    maritalStatus: "Ledig",
  };

  test("stale/default Zvoove values are replaced; birthDate stays as it already was", () => {
    const targets = buildCanonicalTargets(ppProfile);
    if (!targets.success) throw new Error("expected targets");

    const result = mapCandidateToUpdateRequest(
      candidate({
        birthDate: "2000-08-05",
        birthCountryCode: null,
        citizenshipCountryCode: null,
        gender: "Indefinite",
        maritalStatus: null,
      }),
      targets.targets,
    );

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.request).toMatchObject({
        birthDate: "2000-08-05",
        birthCountryCode: "DE",
        citizenshipCountryCode: "DE",
        gender: "Male",
        maritalStatus: "NotMarried",
      });
      expect(result.current).toMatchObject({ birthDate: "2000-08-05", gender: "Indefinite" });
      expect(result.current).not.toHaveProperty("birthCountryCode");
      expect(result.current).not.toHaveProperty("citizenshipCountryCode");
      expect(result.current).not.toHaveProperty("maritalStatus");
    }
  });
});

describe("mapCandidateToUpdateRequest — salutation (Anrede, Ticket #79)", () => {
  test("Herr target writes salutation Mr and leaves letterSalutation and gender untouched", () => {
    const result = mapCandidateToUpdateRequest(
      candidate({ salutation: "Mrs", letterSalutation: "Sehr geehrte Frau Musterfrau", gender: "Female" }),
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
    const result = mapCandidateToUpdateRequest(candidate({ salutation: null }), { salutation: "Mrs" });
    expect(result.success).toBe(true);
    if (result.success) expect(result.request).toMatchObject({ salutation: "Mrs" });
  });

  test("no salutation target (historical NULL Anrede) preserves the existing Zvoove salutation", () => {
    const result = mapCandidateToUpdateRequest(candidate({ salutation: "Mrs" }), {});
    expect(result.success).toBe(true);
    if (result.success) expect(result.request).toMatchObject({ salutation: "Mrs" });
  });

  test("no salutation target and none in Zvoove: nothing is invented", () => {
    const result = mapCandidateToUpdateRequest(candidate({ salutation: null }), {});
    expect(result.success).toBe(true);
    if (result.success) expect(result.request).not.toHaveProperty("salutation");
  });

  test("current values expose the existing salutation for verification", () => {
    const result = mapCandidateToUpdateRequest(candidate({ salutation: "Mr" }), {});
    expect(result.success).toBe(true);
    if (result.success) expect(result.current).toMatchObject({ salutation: "Mr" });
  });
});

describe("mapCandidateToUpdateRequest — request validation diagnostics", () => {
  const SECRET_STREET = "Maria Heckner Strasse 100007276 mit einem viel zu langen Zusatz";

  function failingCandidate(): ZvooveCandidateFull {
    const base = candidate();
    return candidate({
      firstName: "Maria",
      lastName: "Heckner",
      address: { ...base.address!, streetAddress: SECRET_STREET },
    });
  }

  test("logs only path, issue code and received type under a fixed event name, and still fails closed", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = mapCandidateToUpdateRequest(failingCandidate(), noTargets);
      expect(result).toEqual({ success: false, errorCode: "zvoove_validation_failed" });

      expect(spy).toHaveBeenCalledTimes(1);
      const [event, fields] = spy.mock.calls[0];
      expect(event).toBe("zvoove_candidate_mapping_validation_failed");
      expect(fields).toEqual({ issues: [{ path: "address.streetAddress", code: "too_big", received: "string" }] });
    } finally {
      spy.mockRestore();
    }
  });

  test("never logs values, names, Personalnummer or identifiers", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mapCandidateToUpdateRequest(failingCandidate(), noTargets);
      const logged = JSON.stringify(spy.mock.calls);
      for (const forbidden of ["Maria", "Heckner", "100007276", "Strasse", "300006125", "existing@example.invalid", "DE12500105170648489890", "f106dfbb"]) {
        expect(logged).not.toContain(forbidden);
      }
    } finally {
      spy.mockRestore();
    }
  });

  test("a valid request logs nothing", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(mapCandidateToUpdateRequest(candidate(), noTargets).success).toBe(true);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
