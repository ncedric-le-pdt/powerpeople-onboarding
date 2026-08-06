import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  createAdditionalInfoSchema,
  toAdditionalInfoPayload,
  type AdditionalInfoFormValues,
} from "@/lib/onboarding/additional-info-schema";

const baseValues = {
  insuranceType: "gesetzlich",
  insuranceStatus: "self",
  providerName: "AOK",
  hasResidencePermit: "",
  hasWorkPermit: "",
  permitValidUntil: "",
};

describe("createAdditionalInfoSchema(true) — EU applicant", () => {
  const schema = createAdditionalInfoSchema(true);

  test("accepts a valid payload with permit fields empty", () => {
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

  test("permit answers are not required — any string (including empty) passes", () => {
    expect(schema.safeParse({ ...baseValues, hasResidencePermit: "", hasWorkPermit: "" }).success).toBe(
      true,
    );
  });
});

describe("createAdditionalInfoSchema(false) — non-EU applicant", () => {
  const schema = createAdditionalInfoSchema(false);
  const nonEuValues = {
    ...baseValues,
    hasResidencePermit: "yes",
    hasWorkPermit: "no",
  };

  test("accepts a valid payload with permit answers supplied", () => {
    expect(schema.safeParse(nonEuValues).success).toBe(true);
  });

  test("hasResidencePermit is required (rejected when empty)", () => {
    expect(schema.safeParse({ ...nonEuValues, hasResidencePermit: "" }).success).toBe(false);
  });

  test("hasWorkPermit is required (rejected when empty)", () => {
    expect(schema.safeParse({ ...nonEuValues, hasWorkPermit: "" }).success).toBe(false);
  });

  test.each(["yes", "no"])("hasResidencePermit accepts %s", (value) => {
    expect(schema.safeParse({ ...nonEuValues, hasResidencePermit: value }).success).toBe(true);
  });

  test.each(["yes", "no"])("hasWorkPermit accepts %s", (value) => {
    expect(schema.safeParse({ ...nonEuValues, hasWorkPermit: value }).success).toBe(true);
  });

  test("insurance fields remain required", () => {
    expect(schema.safeParse({ ...nonEuValues, insuranceType: "" }).success).toBe(false);
  });

  describe("permitValidUntil", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(Date.UTC(2026, 7, 6)));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    test("is optional — empty is valid (represents an unbefristet permit)", () => {
      expect(schema.safeParse({ ...nonEuValues, permitValidUntil: "" }).success).toBe(true);
    });

    test("accepts a valid future date", () => {
      expect(schema.safeParse({ ...nonEuValues, permitValidUntil: "2027-01-01" }).success).toBe(
        true,
      );
    });

    test("rejects a malformed date", () => {
      expect(
        schema.safeParse({ ...nonEuValues, permitValidUntil: "not-a-date" }).success,
      ).toBe(false);
    });

    test("rejects an impossible calendar date", () => {
      expect(schema.safeParse({ ...nonEuValues, permitValidUntil: "2027-02-30" }).success).toBe(
        false,
      );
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
});

describe("toAdditionalInfoPayload", () => {
  const values: AdditionalInfoFormValues = {
    insuranceType: "gesetzlich",
    insuranceStatus: "self",
    providerName: "AOK",
    hasResidencePermit: "yes",
    hasWorkPermit: "no",
    permitValidUntil: "2027-01-01",
  };

  test("EU applicant: forces all permit fields to null regardless of form state", () => {
    const payload = toAdditionalInfoPayload(values, true);
    expect(payload.hasResidencePermit).toBeNull();
    expect(payload.hasWorkPermit).toBeNull();
    expect(payload.permitValidUntil).toBeNull();
  });

  test("non-EU applicant: converts yes/no permit answers to real booleans", () => {
    const payload = toAdditionalInfoPayload(values, false);
    expect(payload.hasResidencePermit).toBe(true);
    expect(payload.hasWorkPermit).toBe(false);
  });

  test("non-EU applicant: converts empty permitValidUntil to null", () => {
    const payload = toAdditionalInfoPayload({ ...values, permitValidUntil: "" }, false);
    expect(payload.permitValidUntil).toBeNull();
  });

  test("non-EU applicant: preserves a supplied permitValidUntil", () => {
    const payload = toAdditionalInfoPayload(values, false);
    expect(payload.permitValidUntil).toBe("2027-01-01");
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
