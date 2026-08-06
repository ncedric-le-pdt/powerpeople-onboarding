import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  employmentSchema,
  toEmploymentPayload,
  type EmploymentFormValues,
} from "@/lib/onboarding/employment-schema";

const basePayload = {
  currentStatus: "employed",
  otherCurrentStatus: "",
  desiredStartDate: "",
  hasSecondaryEmployment: "no",
  secondaryEmploymentType: "",
  secondaryEmploymentOther: "",
  apprenticeshipCompanyName: "",
};

describe("employmentSchema — every current status", () => {
  test.each(["employed", "job_seeking", "school_student", "university_student", "other" /* apprentice covered separately */])(
    "accepts a minimal valid payload for currentStatus=%s",
    (status) => {
      const payload = {
        ...basePayload,
        currentStatus: status,
        otherCurrentStatus: status === "other" ? "Praktikant" : "",
      };
      const result = employmentSchema.safeParse(payload);
      expect(result.success).toBe(true);
    },
  );

  test("accepts apprentice with a company name", () => {
    const result = employmentSchema.safeParse({
      ...basePayload,
      currentStatus: "apprentice",
      apprenticeshipCompanyName: "Acme GmbH",
    });
    expect(result.success).toBe(true);
  });

  // school_student is proven valid above with no document/certificate
  // field present anywhere in the payload — the schema simply has no
  // such field, so it can never block save.
});

describe("employmentSchema — hasSecondaryEmployment", () => {
  test("rejects when unanswered", () => {
    expect(
      employmentSchema.safeParse({ ...basePayload, hasSecondaryEmployment: "" }).success,
    ).toBe(false);
  });

  test('accepts "yes" with a valid type', () => {
    expect(
      employmentSchema.safeParse({
        ...basePayload,
        hasSecondaryEmployment: "yes",
        secondaryEmploymentType: "mini_job",
      }).success,
    ).toBe(true);
  });

  test('accepts "no"', () => {
    expect(
      employmentSchema.safeParse({ ...basePayload, hasSecondaryEmployment: "no" }).success,
    ).toBe(true);
  });
});

describe("employmentSchema — secondary employment type (yes required)", () => {
  test("rejects empty type when hasSecondaryEmployment=yes", () => {
    const result = employmentSchema.safeParse({
      ...basePayload,
      hasSecondaryEmployment: "yes",
      secondaryEmploymentType: "",
    });
    expect(result.success).toBe(false);
  });

  test.each(["mini_job", "short_term", "part_time", "full_time", "other"])(
    "accepts type=%s",
    (type) => {
      const result = employmentSchema.safeParse({
        ...basePayload,
        hasSecondaryEmployment: "yes",
        secondaryEmploymentType: type,
        secondaryEmploymentOther: type === "other" ? "Freelance-Projekt" : "",
      });
      expect(result.success).toBe(true);
    },
  );
});

describe("employmentSchema — secondaryEmploymentOther (type=other required)", () => {
  test("rejects empty secondaryEmploymentOther when type=other", () => {
    const result = employmentSchema.safeParse({
      ...basePayload,
      hasSecondaryEmployment: "yes",
      secondaryEmploymentType: "other",
      secondaryEmploymentOther: "",
    });
    expect(result.success).toBe(false);
  });

  test("rejects whitespace-only secondaryEmploymentOther when type=other", () => {
    const result = employmentSchema.safeParse({
      ...basePayload,
      hasSecondaryEmployment: "yes",
      secondaryEmploymentType: "other",
      secondaryEmploymentOther: "   ",
    });
    expect(result.success).toBe(false);
  });
});

describe("employmentSchema — apprenticeshipCompanyName (apprentice required)", () => {
  test("rejects empty company name for apprentice", () => {
    expect(
      employmentSchema.safeParse({ ...basePayload, currentStatus: "apprentice" }).success,
    ).toBe(false);
  });

  test("rejects whitespace-only company name for apprentice", () => {
    expect(
      employmentSchema.safeParse({
        ...basePayload,
        currentStatus: "apprentice",
        apprenticeshipCompanyName: "   ",
      }).success,
    ).toBe(false);
  });
});

describe("employmentSchema — otherCurrentStatus (other required)", () => {
  test("rejects empty otherCurrentStatus when currentStatus=other", () => {
    expect(
      employmentSchema.safeParse({ ...basePayload, currentStatus: "other" }).success,
    ).toBe(false);
  });

  test("rejects whitespace-only otherCurrentStatus when currentStatus=other", () => {
    expect(
      employmentSchema.safeParse({
        ...basePayload,
        currentStatus: "other",
        otherCurrentStatus: "   ",
      }).success,
    ).toBe(false);
  });
});

describe("employmentSchema — desiredStartDate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.UTC(2026, 7, 6)));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("accepts empty (optional)", () => {
    expect(employmentSchema.safeParse({ ...basePayload, desiredStartDate: "" }).success).toBe(
      true,
    );
  });

  test("accepts today", () => {
    expect(
      employmentSchema.safeParse({ ...basePayload, desiredStartDate: "2026-08-06" }).success,
    ).toBe(true);
  });

  test("accepts a future date", () => {
    expect(
      employmentSchema.safeParse({ ...basePayload, desiredStartDate: "2026-09-01" }).success,
    ).toBe(true);
  });

  test("rejects a past date", () => {
    expect(
      employmentSchema.safeParse({ ...basePayload, desiredStartDate: "2026-08-05" }).success,
    ).toBe(false);
  });

  test("rejects malformed date input", () => {
    expect(
      employmentSchema.safeParse({ ...basePayload, desiredStartDate: "not-a-date" }).success,
    ).toBe(false);
  });
});

describe("toEmploymentPayload", () => {
  const values: EmploymentFormValues = {
    ...basePayload,
  };

  test("converts hasSecondaryEmployment to a real boolean", () => {
    expect(toEmploymentPayload({ ...values, hasSecondaryEmployment: "yes", secondaryEmploymentType: "mini_job" }).hasSecondaryEmployment).toBe(true);
    expect(toEmploymentPayload({ ...values, hasSecondaryEmployment: "no" }).hasSecondaryEmployment).toBe(false);
  });

  test("clears stale secondary employment type/other when answer is no", () => {
    const payload = toEmploymentPayload({
      ...values,
      hasSecondaryEmployment: "no",
      // Stale values that would remain in react-hook-form state after
      // switching the answer back to "no" — must be force-cleared.
      secondaryEmploymentType: "mini_job",
      secondaryEmploymentOther: "stale text",
    });
    expect(payload.secondaryEmploymentType).toBeNull();
    expect(payload.secondaryEmploymentOther).toBeNull();
  });

  test("clears stale secondaryEmploymentOther when type is no longer other", () => {
    const payload = toEmploymentPayload({
      ...values,
      hasSecondaryEmployment: "yes",
      secondaryEmploymentType: "mini_job",
      secondaryEmploymentOther: "stale text from when type was other",
    });
    expect(payload.secondaryEmploymentOther).toBeNull();
  });

  test("clears apprenticeshipCompanyName for non-apprentice status", () => {
    const payload = toEmploymentPayload({
      ...values,
      currentStatus: "employed",
      apprenticeshipCompanyName: "stale company name",
    });
    expect(payload.apprenticeshipCompanyName).toBeNull();
  });

  test("preserves apprenticeshipCompanyName for apprentice status", () => {
    const payload = toEmploymentPayload({
      ...values,
      currentStatus: "apprentice",
      apprenticeshipCompanyName: "Acme GmbH",
    });
    expect(payload.apprenticeshipCompanyName).toBe("Acme GmbH");
  });

  test("clears otherCurrentStatus for non-other status", () => {
    const payload = toEmploymentPayload({
      ...values,
      currentStatus: "employed",
      otherCurrentStatus: "stale description",
    });
    expect(payload.otherCurrentStatus).toBeNull();
  });

  test("preserves otherCurrentStatus when currentStatus=other", () => {
    const payload = toEmploymentPayload({
      ...values,
      currentStatus: "other",
      otherCurrentStatus: "Praktikant",
    });
    expect(payload.otherCurrentStatus).toBe("Praktikant");
  });

  test("preserves secondaryEmploymentOther when type=other", () => {
    const payload = toEmploymentPayload({
      ...values,
      hasSecondaryEmployment: "yes",
      secondaryEmploymentType: "other",
      secondaryEmploymentOther: "Freelance-Projekt",
    });
    expect(payload.secondaryEmploymentOther).toBe("Freelance-Projekt");
  });

  test("converts empty desiredStartDate to null", () => {
    expect(toEmploymentPayload({ ...values, desiredStartDate: "" }).desiredStartDate).toBeNull();
  });

  test("preserves a supplied desiredStartDate", () => {
    expect(
      toEmploymentPayload({ ...values, desiredStartDate: "2026-09-01" }).desiredStartDate,
    ).toBe("2026-09-01");
  });
});
