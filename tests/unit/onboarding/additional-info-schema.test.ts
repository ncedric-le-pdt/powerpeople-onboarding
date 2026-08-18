import { describe, expect, test } from "vitest";
import {
  createAdditionalInfoSchema,
  toAdditionalInfoPayload,
  type AdditionalInfoFormValues,
} from "@/lib/onboarding/additional-info-schema";

const baseValues = {
  insuranceType: "gesetzlich",
  insuranceStatus: "self",
  providerName: "AOK",
  residencePermitValidUntil: "",
  workPermitValidUntil: "",
};

describe("createAdditionalInfoSchema(true) — EU applicant", () => {
  const schema = createAdditionalInfoSchema(true);

  test("accepts a valid payload with permit date fields empty", () => {
    expect(schema.safeParse(baseValues).success).toBe(true);
  });

  test("insuranceType is required", () => {
    expect(schema.safeParse({ ...baseValues, insuranceType: "" }).success).toBe(false);
  });

  test("insuranceStatus is required", () => {
    expect(schema.safeParse({ ...baseValues, insuranceStatus: "" }).success).toBe(false);
  });

  test("providerName is required", () => {
    expect(schema.safeParse({ ...baseValues, providerName: "" }).success).toBe(false);
  });

  test("permit dates are not validated at all for an EU applicant — any string passes", () => {
    expect(
      schema.safeParse({ ...baseValues, residencePermitValidUntil: "not-a-date", workPermitValidUntil: "also-not" })
        .success,
    ).toBe(true);
  });
});

describe("createAdditionalInfoSchema(false) — non-EU applicant", () => {
  const schema = createAdditionalInfoSchema(false);

  test("accepts a valid payload with both permit dates empty (permits remain optional/non-blocking)", () => {
    expect(schema.safeParse(baseValues).success).toBe(true);
  });

  test("accepts a valid payload with both permit dates supplied", () => {
    expect(
      schema.safeParse({ ...baseValues, residencePermitValidUntil: "2027-01-01", workPermitValidUntil: "2028-06-15" })
        .success,
    ).toBe(true);
  });

  test("insurance fields remain required", () => {
    expect(schema.safeParse({ ...baseValues, insuranceType: "" }).success).toBe(false);
  });

  describe("residencePermitValidUntil / workPermitValidUntil — real calendar-date validation", () => {
    test("empty is valid for both (represents an unbefristet permit or simply not yet supplied)", () => {
      expect(
        schema.safeParse({ ...baseValues, residencePermitValidUntil: "", workPermitValidUntil: "" }).success,
      ).toBe(true);
    });

    test("accepts a valid future date", () => {
      expect(schema.safeParse({ ...baseValues, residencePermitValidUntil: "2027-01-01" }).success).toBe(true);
    });

    test("accepts a valid past date (an expired permit is still worth recording)", () => {
      expect(schema.safeParse({ ...baseValues, workPermitValidUntil: "2020-01-01" }).success).toBe(true);
    });

    test("rejects a malformed residencePermitValidUntil", () => {
      expect(
        schema.safeParse({ ...baseValues, residencePermitValidUntil: "not-a-date" }).success,
      ).toBe(false);
    });

    test("rejects a malformed workPermitValidUntil", () => {
      expect(schema.safeParse({ ...baseValues, workPermitValidUntil: "not-a-date" }).success).toBe(false);
    });

    test("rejects an impossible calendar date", () => {
      expect(
        schema.safeParse({ ...baseValues, residencePermitValidUntil: "2027-02-30" }).success,
      ).toBe(false);
    });

    test("both dates are independent — one being invalid does not affect the other's own validity", () => {
      const result = schema.safeParse({
        ...baseValues,
        residencePermitValidUntil: "not-a-date",
        workPermitValidUntil: "2027-01-01",
      });
      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error.issues.some((issue) => issue.path.includes("workPermitValidUntil"))).toBe(false);
    });
  });
});

describe("insurance option enums", () => {
  const schema = createAdditionalInfoSchema(true);

  test.each(["gesetzlich", "privat"])("insuranceType accepts %s", (value) => {
    expect(schema.safeParse({ ...baseValues, insuranceType: value }).success).toBe(true);
  });

  test("insuranceType rejects an unknown enum value", () => {
    expect(schema.safeParse({ ...baseValues, insuranceType: "unknown" }).success).toBe(false);
  });

  test.each(["self", "family"])("insuranceStatus accepts %s", (value) => {
    expect(schema.safeParse({ ...baseValues, insuranceStatus: value }).success).toBe(true);
  });

  test("insuranceStatus rejects an unknown enum value", () => {
    expect(schema.safeParse({ ...baseValues, insuranceStatus: "unknown" }).success).toBe(false);
  });
});

describe("providerName", () => {
  const schema = createAdditionalInfoSchema(true);

  test("rejects empty", () => {
    expect(schema.safeParse({ ...baseValues, providerName: "" }).success).toBe(false);
  });

  test("rejects whitespace-only", () => {
    expect(schema.safeParse({ ...baseValues, providerName: "   " }).success).toBe(false);
  });

  test("trims a valid name", () => {
    const result = schema.safeParse({ ...baseValues, providerName: "  AOK  " });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.providerName).toBe("AOK");
    }
  });
});

describe("schema shape does not include removed/out-of-scope fields", () => {
  test("no emergency-contact fields exist", () => {
    const shape = createAdditionalInfoSchema(true).shape;
    expect(Object.keys(shape).some((key) => /emergency/i.test(key))).toBe(false);
  });

  test("no applicant-controlled isEuCitizen field exists", () => {
    const shape = createAdditionalInfoSchema(true).shape;
    expect(Object.keys(shape)).not.toContain("isEuCitizen");
  });

  test("the old yes/no permit fields no longer exist", () => {
    const shape = createAdditionalInfoSchema(true).shape;
    expect(Object.keys(shape)).not.toContain("hasResidencePermit");
    expect(Object.keys(shape)).not.toContain("hasWorkPermit");
  });
});

describe("toAdditionalInfoPayload", () => {
  const values: AdditionalInfoFormValues = {
    insuranceType: "gesetzlich",
    insuranceStatus: "self",
    providerName: "AOK",
    residencePermitValidUntil: "2027-01-01",
    workPermitValidUntil: "2028-06-15",
  };

  test("EU applicant: forces both permit dates to null regardless of form state", () => {
    const payload = toAdditionalInfoPayload(values, true);
    expect(payload.residencePermitValidUntil).toBeNull();
    expect(payload.workPermitValidUntil).toBeNull();
  });

  test("non-EU applicant: preserves supplied permit dates", () => {
    const payload = toAdditionalInfoPayload(values, false);
    expect(payload.residencePermitValidUntil).toBe("2027-01-01");
    expect(payload.workPermitValidUntil).toBe("2028-06-15");
  });

  test("non-EU applicant: converts empty permit dates to null", () => {
    const payload = toAdditionalInfoPayload(
      { ...values, residencePermitValidUntil: "", workPermitValidUntil: "" },
      false,
    );
    expect(payload.residencePermitValidUntil).toBeNull();
    expect(payload.workPermitValidUntil).toBeNull();
  });

  test("insurance fields are preserved unchanged regardless of EU status", () => {
    const euPayload = toAdditionalInfoPayload(values, true);
    const nonEuPayload = toAdditionalInfoPayload(values, false);
    expect(euPayload.insuranceType).toBe("gesetzlich");
    expect(nonEuPayload.insuranceType).toBe("gesetzlich");
  });
});

// Not tested: passing a null isEuCitizen into createAdditionalInfoSchema.
// The factory's parameter is typed as plain `boolean`, not
// `boolean | null` — the null ("not yet determinable") case is handled
// entirely upstream (the form/Server Action never reach this factory for
// a null-EU applicant), so there is no in-schema behavior to test without
// inventing one.
