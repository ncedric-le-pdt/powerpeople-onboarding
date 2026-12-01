import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  personalDataSchema,
  toPersonalDataPayload,
  type PersonalDataFormValues,
} from "@/lib/onboarding/personal-data-schema";
import {
  resolveLegacyGenderValue,
  resolveLegacyMaritalStatusValue,
} from "@/lib/onboarding/personal-data-options";

const validPayload = {
  firstName: "Anaïs",
  lastName: "Müller-Lüdenscheid",
  dateOfBirth: "1990-05-15",
  placeOfBirth: "Berlin",
  countryOfBirth: "Deutschland",
  nationality: "Deutschland",
  salutation: "Herr",
  gender: "Männlich",
  maritalStatus: "Ledig",
  branch: "Mannheim",
};

describe("personalDataSchema — valid payload", () => {
  test("accepts a full canonical payload", () => {
    expect(personalDataSchema.safeParse(validPayload).success).toBe(true);
  });

  test("accepts a valid non-EU nationality", () => {
    const result = personalDataSchema.safeParse({ ...validPayload, nationality: "Kamerun" });
    expect(result.success).toBe(true);
  });
});

describe("personalDataSchema — required fields", () => {
  // Mannheim pilot ticket: every field on this first step is mandatory —
  // placeOfBirth/countryOfBirth/gender/maritalStatus join the fields
  // that were already required.
  test.each([
    "firstName",
    "lastName",
    "dateOfBirth",
    "placeOfBirth",
    "countryOfBirth",
    "nationality",
    "salutation",
    "gender",
    "maritalStatus",
    "branch",
  ])("rejects when %s is empty", (field) => {
    const result = personalDataSchema.safeParse({ ...validPayload, [field]: "" });
    expect(result.success).toBe(false);
  });

  test("accepts the full payload when every field is filled", () => {
    expect(personalDataSchema.safeParse(validPayload).success).toBe(true);
  });
});

describe("personalDataSchema — salutation (Anrede)", () => {
  test.each(["Herr", "Frau"])("accepts %s", (salutation) => {
    expect(personalDataSchema.safeParse({ ...validPayload, salutation }).success).toBe(true);
  });

  test("rejects a missing salutation", () => {
    const { salutation: _omitted, ...withoutSalutation } = validPayload;
    void _omitted;
    expect(personalDataSchema.safeParse(withoutSalutation).success).toBe(false);
  });

  test.each(["", "Divers", "herr", "FRAU", "Mr", "Mrs", "Keine Angabe", "Dr.", "Herr; drop table"])(
    "rejects the invalid value %j",
    (salutation) => {
      expect(personalDataSchema.safeParse({ ...validPayload, salutation }).success).toBe(false);
    },
  );
});

describe("personalDataSchema — branch", () => {
  test.each(["Mannheim", "Hannover", "Stuttgart", "Frankfurt", "Berlin", "Hamburg"])(
    "accepts the canonical branch %s",
    (branch) => {
      expect(personalDataSchema.safeParse({ ...validPayload, branch }).success).toBe(true);
    },
  );

  test("rejects an arbitrary branch string", () => {
    expect(personalDataSchema.safeParse({ ...validPayload, branch: "Nichtexistente Stadt" }).success).toBe(false);
  });

  test("rejects Bremen, which is no longer a PowerPeople branch", () => {
    expect(personalDataSchema.safeParse({ ...validPayload, branch: "Bremen" }).success).toBe(false);
  });

  test("rejects an empty branch", () => {
    expect(personalDataSchema.safeParse({ ...validPayload, branch: "" }).success).toBe(false);
  });
});

describe("personalDataSchema — nationality", () => {
  test("rejects an unrecognized nationality", () => {
    expect(
      personalDataSchema.safeParse({ ...validPayload, nationality: "Not A Real Country" })
        .success,
    ).toBe(false);
  });

  test('rejects legacy "Kenyan" (not a stored canonical value)', () => {
    expect(
      personalDataSchema.safeParse({ ...validPayload, nationality: "Kenyan" }).success,
    ).toBe(false);
  });

  test("countryOfBirth is independent of nationality — need not match it", () => {
    const result = personalDataSchema.safeParse({
      ...validPayload,
      nationality: "Deutschland",
      countryOfBirth: "Kamerun",
    });
    expect(result.success).toBe(true);
  });

  // Mannheim pilot ticket: countryOfBirth is now required, unlike before.
  test("rejects an empty countryOfBirth regardless of nationality", () => {
    const result = personalDataSchema.safeParse({ ...validPayload, countryOfBirth: "" });
    expect(result.success).toBe(false);
  });

  test("rejects an unrecognized countryOfBirth", () => {
    const result = personalDataSchema.safeParse({
      ...validPayload,
      countryOfBirth: "Not A Real Country",
    });
    expect(result.success).toBe(false);
  });
});

describe("personalDataSchema — marital status", () => {
  test.each(["Ledig", "Verheiratet"])("accepts %s", (value) => {
    expect(personalDataSchema.safeParse({ ...validPayload, maritalStatus: value }).success).toBe(
      true,
    );
  });

  test("Ledig is still the canonical stored value (only its label changed)", () => {
    const result = personalDataSchema.safeParse({ ...validPayload, maritalStatus: "Ledig" });
    expect(result.success && result.data.maritalStatus).toBe("Ledig");
  });

  test("rejects the retired Geschieden for new input and does not accept the new label as a value", () => {
    expect(
      personalDataSchema.safeParse({ ...validPayload, maritalStatus: "Geschieden" }).success,
    ).toBe(false);
    expect(
      personalDataSchema.safeParse({ ...validPayload, maritalStatus: "Ledig / Sonstiges" }).success,
    ).toBe(false);
  });

  test.each(["Verwitwet", "Eingetragene Lebenspartnerschaft", "Getrennt lebend", "Keine Angabe"])(
    "rejects removed option %s",
    (value) => {
      expect(
        personalDataSchema.safeParse({ ...validPayload, maritalStatus: value }).success,
      ).toBe(false);
    },
  );
});

describe("legacy value mapping helpers", () => {
  test("resolveLegacyMaritalStatusValue maps a supported legacy value to its current text", () => {
    expect(resolveLegacyMaritalStatusValue("married")).toBe("Verheiratet");
  });

  test("resolveLegacyMaritalStatusValue maps a legacy value that is now removed", () => {
    expect(resolveLegacyMaritalStatusValue("widowed")).toBe("Verwitwet");
  });

  test("a legacy value mapping to a removed option remains invalid for save", () => {
    const resolved = resolveLegacyMaritalStatusValue("widowed");
    expect(personalDataSchema.safeParse({ ...validPayload, maritalStatus: resolved }).success).toBe(
      false,
    );
  });

  test("resolveLegacyGenderValue maps a supported legacy value", () => {
    expect(resolveLegacyGenderValue("male")).toBe("Männlich");
  });

  test("resolveLegacyGenderValue passes through an already-current value unchanged", () => {
    expect(resolveLegacyGenderValue("Männlich")).toBe("Männlich");
  });

  test("resolveLegacyMaritalStatusValue passes through an unrecognized value unchanged", () => {
    expect(resolveLegacyMaritalStatusValue("not-a-legacy-value")).toBe("not-a-legacy-value");
  });
});

describe("personalDataSchema — date of birth", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.UTC(2026, 7, 6)));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("accepts a valid past date", () => {
    expect(
      personalDataSchema.safeParse({ ...validPayload, dateOfBirth: "1990-05-15" }).success,
    ).toBe(true);
  });

  test("accepts today as the not-future boundary (16 years ago today, so also meets the minimum age)", () => {
    expect(
      personalDataSchema.safeParse({ ...validPayload, dateOfBirth: "2010-08-06" }).success,
    ).toBe(true);
  });

  test("rejects tomorrow (future date)", () => {
    expect(
      personalDataSchema.safeParse({ ...validPayload, dateOfBirth: "2026-08-07" }).success,
    ).toBe(false);
  });

  test("rejects an impossible calendar date (Feb 30)", () => {
    expect(
      personalDataSchema.safeParse({ ...validPayload, dateOfBirth: "2024-02-30" }).success,
    ).toBe(false);
  });

  test("rejects Feb 29 in a non-leap year", () => {
    expect(
      personalDataSchema.safeParse({ ...validPayload, dateOfBirth: "2023-02-29" }).success,
    ).toBe(false);
  });

  test("accepts Feb 29 in a leap year (2008, so also well over the minimum age)", () => {
    expect(
      personalDataSchema.safeParse({ ...validPayload, dateOfBirth: "2008-02-29" }).success,
    ).toBe(true);
  });

  test("rejects malformed date input", () => {
    expect(
      personalDataSchema.safeParse({ ...validPayload, dateOfBirth: "not-a-date" }).success,
    ).toBe(false);
  });
});

describe("personalDataSchema — minimum age 16", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.UTC(2026, 7, 6)));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("accepts exactly 16 years old today (calendar-accurate, not a 365*16 day count)", () => {
    const result = personalDataSchema.safeParse({ ...validPayload, dateOfBirth: "2010-08-06" });
    expect(result.success).toBe(true);
  });

  test("rejects one day too young (turns 16 tomorrow)", () => {
    const result = personalDataSchema.safeParse({ ...validPayload, dateOfBirth: "2010-08-07" });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues.some((issue) => issue.message === "Sie müssen mindestens 16 Jahre alt sein.")).toBe(
      true,
    );
  });

  test("rejects a newborn (age 0)", () => {
    const result = personalDataSchema.safeParse({ ...validPayload, dateOfBirth: "2026-08-06" });
    expect(result.success).toBe(false);
  });

  test("accepts well over the minimum age", () => {
    expect(
      personalDataSchema.safeParse({ ...validPayload, dateOfBirth: "1990-05-15" }).success,
    ).toBe(true);
  });

  test("the exact German message is used for an under-16 applicant", () => {
    const result = personalDataSchema.safeParse({ ...validPayload, dateOfBirth: "2015-01-01" });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues.map((issue) => issue.message)).toContain(
      "Sie müssen mindestens 16 Jahre alt sein.",
    );
  });

  test("does not fire the age message for an already-malformed date (avoids a confusing double error)", () => {
    const result = personalDataSchema.safeParse({ ...validPayload, dateOfBirth: "not-a-date" });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues.some((issue) => issue.message === "Sie müssen mindestens 16 Jahre alt sein.")).toBe(
      false,
    );
  });
});

describe("toPersonalDataPayload", () => {
  // Mannheim pilot ticket: every field on this step is now required, so
  // toPersonalDataPayload no longer converts any "" -> null — there is
  // no longer an optional-field boundary to convert at all. This mirrors
  // nationality's own pre-existing "always a non-null string" behavior,
  // now shared by every field on the type.
  const baseValues: PersonalDataFormValues = {
    firstName: "Anaïs",
    lastName: "Müller",
    dateOfBirth: "1990-05-15",
    placeOfBirth: "Berlin",
    countryOfBirth: "Deutschland",
    nationality: "Deutschland",
    salutation: "Herr",
    gender: "Männlich",
    maritalStatus: "Ledig",
    branch: "Mannheim",
  };

  test("passes every field through unchanged — no field is optional anymore", () => {
    expect(toPersonalDataPayload(baseValues)).toEqual({
      firstName: "Anaïs",
      lastName: "Müller",
      dateOfBirth: "1990-05-15",
      placeOfBirth: "Berlin",
      countryOfBirth: "Deutschland",
      nationality: "Deutschland",
      salutation: "Herr",
      gender: "Männlich",
      maritalStatus: "Ledig",
      branch: "Mannheim",
    });
  });
});
