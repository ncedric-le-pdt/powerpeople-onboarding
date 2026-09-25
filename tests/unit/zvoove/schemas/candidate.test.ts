import { describe, expect, test } from "vitest";
import { zvooveCandidateSchema } from "@/lib/zvoove/schemas/candidate";

// A realistic full CandidateDetailsV3Response — every field the real
// Zvoove API returns, not just the ones this DTO cares about. Used to
// prove the schema both extracts what it needs and does NOT silently
// preserve/claim the rest.
const FULL_CANDIDATE_RESPONSE = {
  id: 100007136,
  candidateGuid: "f106dfbb-7527-4039-b271-ac5850055dc1",
  officeId: 100,
  firstName: "Jasin",
  middleName: null,
  lastName: "Testperson",
  jobName: "Electrician",
  email: "jasin@example.invalid",
  birthName: null,
  title: null,
  birthPlace: "Berlin",
  birthCountryCode: "DE",
  letterSalutation: "Herr",
  maritalStatus: "single",
  gender: "male",
  birthDate: "2000-01-01",
  privacySettings: [],
  address: {
    addressId: "1",
    zipCode: "68159",
    streetAddress: "Musterstraße 1",
    cityName: "Mannheim",
    countryCode: "DE",
    phone1: "0151-1234567",
    phone2: "0621-9876543",
    postalLicensePlate: "MA",
  },
  entryDate: null,
  exitDate: null,
  endTrialPeriod: null,
  salutation: "Mr",
  citizenshipCountryCode: "DE",
  expectedSalary: 50000,
  desiredMaxTravelDistance: 50,
  noticePeriod: "3 months",
  unlimitedResidencePermit: true,
  externalPayrollEmployeeNumber: 12345,
  dispatcherId: "DISP1",
  iban: "DE89370400440532013000",
  disabilities: null,
  sourceOfSupply: null,
  mobility: null,
  bankKey: null,
  appliedAs: null,
  applicationDate: null,
  careerHistory: null,
  workPermitDate: "2030-01-01",
  idDocument: null,
  preferredLanguage: null,
  qualifications: null,
};

describe("zvooveCandidateSchema", () => {
  test("accepts a valid, full candidate response", () => {
    const result = zvooveCandidateSchema.safeParse(FULL_CANDIDATE_RESPONSE);
    expect(result.success).toBe(true);
  });

  test("extracts exactly the declared fields — no other property leaks through", () => {
    const result = zvooveCandidateSchema.parse(FULL_CANDIDATE_RESPONSE);
    expect(Object.keys(result).sort()).toEqual([
      "address",
      "email",
      "externalPayrollEmployeeNumber",
      "firstName",
      "id",
      "lastName",
      "officeId",
    ]);
  });

  test("unknown/extra fields present on a real response never cause the parsed value to be mistaken for a full/PUT-safe record", () => {
    const result = zvooveCandidateSchema.parse(FULL_CANDIDATE_RESPONSE);
    expect(result).not.toHaveProperty("iban");
    expect(result).not.toHaveProperty("gender");
    expect(result).not.toHaveProperty("workPermitDate");
    expect(result).not.toHaveProperty("dispatcherId");
  });

  test("phone1 is extracted from address.phone1, not any other field", () => {
    const result = zvooveCandidateSchema.parse(FULL_CANDIDATE_RESPONSE);
    expect(result.address?.phone1).toBe("0151-1234567");
  });

  test.each(["id", "firstName", "lastName", "officeId"] as const)(
    "rejects a response missing the required field %s",
    (field) => {
      const broken = { ...FULL_CANDIDATE_RESPONSE };
      delete (broken as Record<string, unknown>)[field];
      const result = zvooveCandidateSchema.safeParse(broken);
      expect(result.success).toBe(false);
    },
  );

  test("rejects a malformed (string) officeId", () => {
    const result = zvooveCandidateSchema.safeParse({ ...FULL_CANDIDATE_RESPONSE, officeId: "100" });
    expect(result.success).toBe(false);
  });

  test("rejects a blank firstName (API requires minLength 1)", () => {
    const result = zvooveCandidateSchema.safeParse({ ...FULL_CANDIDATE_RESPONSE, firstName: "" });
    expect(result.success).toBe(false);
  });

  test("accepts email absent, null, or a string — all three are valid per the API contract", () => {
    const withoutEmail: Record<string, unknown> = { ...FULL_CANDIDATE_RESPONSE };
    delete withoutEmail.email;
    expect(zvooveCandidateSchema.safeParse(withoutEmail).success).toBe(true);
    expect(zvooveCandidateSchema.safeParse({ ...FULL_CANDIDATE_RESPONSE, email: null }).success).toBe(true);
    expect(zvooveCandidateSchema.safeParse({ ...FULL_CANDIDATE_RESPONSE, email: "a@b.invalid" }).success).toBe(true);
  });

  describe("externalPayrollEmployeeNumber (type [\"integer\",\"null\"], format int32, not required — per CandidateDetailsV3Response)", () => {
    test("accepts a valid integer, parsed as a number (not coerced to string at this boundary)", () => {
      const result = zvooveCandidateSchema.safeParse({ ...FULL_CANDIDATE_RESPONSE, externalPayrollEmployeeNumber: 100007136 });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.externalPayrollEmployeeNumber).toBe(100007136);
        expect(typeof result.data.externalPayrollEmployeeNumber).toBe("number");
      }
    });

    test("accepts a value that differs from candidate.id — the two are never compared or coupled by this schema", () => {
      const result = zvooveCandidateSchema.safeParse({
        ...FULL_CANDIDATE_RESPONSE,
        id: 55555,
        externalPayrollEmployeeNumber: 999999,
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.id).toBe(55555);
        expect(result.data.externalPayrollEmployeeNumber).toBe(999999);
      }
    });

    test("accepts the key absent entirely — not in the spec's `required` list", () => {
      const withoutField: Record<string, unknown> = { ...FULL_CANDIDATE_RESPONSE };
      delete withoutField.externalPayrollEmployeeNumber;
      const result = zvooveCandidateSchema.safeParse(withoutField);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.externalPayrollEmployeeNumber).toBeUndefined();
      }
    });

    test("accepts null — an explicitly documented member of the type union", () => {
      const result = zvooveCandidateSchema.safeParse({ ...FULL_CANDIDATE_RESPONSE, externalPayrollEmployeeNumber: null });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.externalPayrollEmployeeNumber).toBeNull();
      }
    });

    test("rejects a string wire value — the spec declares this field as integer/null, never string, even though it looks numeric", () => {
      const result = zvooveCandidateSchema.safeParse({ ...FULL_CANDIDATE_RESPONSE, externalPayrollEmployeeNumber: "100007136" });
      expect(result.success).toBe(false);
    });

    test("rejects a non-integer number (format int32 is a whole number)", () => {
      const result = zvooveCandidateSchema.safeParse({ ...FULL_CANDIDATE_RESPONSE, externalPayrollEmployeeNumber: 100007136.5 });
      expect(result.success).toBe(false);
    });

    test("rejects a boolean or object wire value", () => {
      expect(zvooveCandidateSchema.safeParse({ ...FULL_CANDIDATE_RESPONSE, externalPayrollEmployeeNumber: true }).success).toBe(false);
      expect(zvooveCandidateSchema.safeParse({ ...FULL_CANDIDATE_RESPONSE, externalPayrollEmployeeNumber: {} }).success).toBe(false);
    });
  });

  test("accepts address absent entirely — it is not a required key", () => {
    const withoutAddress: Record<string, unknown> = { ...FULL_CANDIDATE_RESPONSE };
    delete withoutAddress.address;
    const result = zvooveCandidateSchema.safeParse(withoutAddress);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.address).toBeUndefined();
    }
  });

  test("accepts address as explicit JSON null — live API evidence (candidate 1303) showed this", () => {
    const result = zvooveCandidateSchema.safeParse({ ...FULL_CANDIDATE_RESPONSE, address: null });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.address).toBeNull();
    }
  });

  test("accepts address as a valid object", () => {
    const result = zvooveCandidateSchema.safeParse(FULL_CANDIDATE_RESPONSE);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.address).toEqual({ phone1: FULL_CANDIDATE_RESPONSE.address.phone1 });
    }
  });

  test("accepts address.phone1 absent or null", () => {
    const withNullPhone = { ...FULL_CANDIDATE_RESPONSE, address: { ...FULL_CANDIDATE_RESPONSE.address, phone1: null } };
    expect(zvooveCandidateSchema.safeParse(withNullPhone).success).toBe(true);

    const addressWithoutPhone: Record<string, unknown> = { ...FULL_CANDIDATE_RESPONSE.address };
    delete addressWithoutPhone.phone1;
    const withoutPhone = { ...FULL_CANDIDATE_RESPONSE, address: addressWithoutPhone };
    expect(zvooveCandidateSchema.safeParse(withoutPhone).success).toBe(true);
  });

  test("rejects a completely malformed response (not an object)", () => {
    expect(zvooveCandidateSchema.safeParse(null).success).toBe(false);
    expect(zvooveCandidateSchema.safeParse("not an object").success).toBe(false);
    expect(zvooveCandidateSchema.safeParse([]).success).toBe(false);
  });
});
