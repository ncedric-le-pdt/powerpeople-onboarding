import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  createEmploymentSchema,
  toEmploymentPayload as toEmploymentPayloadForYear,
  type EmploymentFormValues,
} from "@/lib/onboarding/employment-schema";

// Pinned Berlin date context (T2): the schema never reads the clock for
// the T2 rules, so every case below is deterministic.
const CONTEXT = { today: "2026-08-06", year: 2026 };
const employmentSchema = createEmploymentSchema(CONTEXT);
const toEmploymentPayload = (values: EmploymentFormValues) =>
  toEmploymentPayloadForYear(values, CONTEXT.year);

const basePayload: EmploymentFormValues = {
  currentStatus: "employed",
  otherCurrentStatus: "",
  desiredStartDate: "",
  hasSecondaryEmployment: "no",
  secondaryEmploymentType: "",
  secondaryEmploymentOther: "",
  secondaryEmployerName: "",
  apprenticeshipCompanyName: "",
  currentEmployerName: "Beispiel GmbH",
  currentEmploymentType: "full_time",
  hadTempAgencyEmployment18m: "no",
  priorAgencyEmployerName: "",
  priorAgencyFrom: "",
  priorAgencyTo: "",
  priorAgencyClientName: "",
  hadShortTermEmploymentThisYear: "no",
  shortTermEmploymentDays: "",
};

describe("employmentSchema — every current status", () => {
  test.each(["employed", "working_student", "job_seeking", "school_student", "university_student", "other" /* apprentice covered separately */])(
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
        secondaryEmployerName: "Nebenjob GmbH",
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

  test.each(["mini_job", "short_term", "part_time", "other"])(
    "accepts type=%s",
    (type) => {
      const result = employmentSchema.safeParse({
        ...basePayload,
        hasSecondaryEmployment: "yes",
        secondaryEmploymentType: type,
        secondaryEmploymentOther: type === "other" ? "Freelance-Projekt" : "",
        secondaryEmployerName: "Nebenjob GmbH",
      });
      expect(result.success).toBe(true);
    },
  );

  test("rejects Vollzeit (full_time) for new input, even with an employer name", () => {
    const result = employmentSchema.safeParse({
      ...basePayload,
      hasSecondaryEmployment: "yes",
      secondaryEmploymentType: "full_time",
      secondaryEmployerName: "Nebenjob GmbH",
    });
    expect(result.success).toBe(false);
    expect(
      result.success ? [] : result.error.issues.map((issue) => issue.path.join(".")),
    ).toEqual(["secondaryEmploymentType"]);
  });
});

describe("employmentSchema — secondaryEmployerName (typed secondary employment required)", () => {
  const typed = {
    ...basePayload,
    hasSecondaryEmployment: "yes",
    secondaryEmploymentType: "part_time",
  };
  const issuePaths = (values: unknown) => {
    const result = employmentSchema.safeParse(values);
    return result.success ? [] : result.error.issues.map((issue) => issue.path.join("."));
  };

  test("rejects an empty name once a type is selected", () => {
    expect(issuePaths({ ...typed, secondaryEmployerName: "" })).toEqual(["secondaryEmployerName"]);
  });

  test("rejects a whitespace-only name", () => {
    expect(issuePaths({ ...typed, secondaryEmployerName: "   " })).toEqual(["secondaryEmployerName"]);
  });

  test("accepts exactly 100 characters, rejects 101", () => {
    expect(employmentSchema.safeParse({ ...typed, secondaryEmployerName: "a".repeat(100) }).success).toBe(true);
    expect(issuePaths({ ...typed, secondaryEmployerName: "a".repeat(101) })).toEqual(["secondaryEmployerName"]);
  });

  test("trims the name", () => {
    const result = employmentSchema.safeParse({ ...typed, secondaryEmployerName: "  Nebenjob GmbH  " });
    expect(result.success && result.data.secondaryEmployerName).toBe("Nebenjob GmbH");
  });

  test("is not required (and not reported) while no type is selected — the type error alone is raised", () => {
    expect(
      issuePaths({ ...basePayload, hasSecondaryEmployment: "yes", secondaryEmploymentType: "", secondaryEmployerName: "" }),
    ).toEqual(["secondaryEmploymentType"]);
  });

  test("is not required when hasSecondaryEmployment is no", () => {
    expect(
      employmentSchema.safeParse({ ...basePayload, hasSecondaryEmployment: "no", secondaryEmployerName: "" }).success,
    ).toBe(true);
  });

  test("is independent of the Hauptbeschäftigung employer and the Ausbildungsbetrieb", () => {
    expect(
      issuePaths({ ...typed, currentEmployerName: "Haupt GmbH", apprenticeshipCompanyName: "Azubi AG", secondaryEmployerName: "" }),
    ).toEqual(["secondaryEmployerName"]);
  });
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

  test("sends secondaryEmployerName for a typed secondary employment and keeps it across type changes", () => {
    const base = { ...values, hasSecondaryEmployment: "yes", secondaryEmployerName: "Nebenjob GmbH" };
    expect(toEmploymentPayload({ ...base, secondaryEmploymentType: "mini_job" }).secondaryEmployerName).toBe("Nebenjob GmbH");
    expect(toEmploymentPayload({ ...base, secondaryEmploymentType: "part_time" }).secondaryEmployerName).toBe("Nebenjob GmbH");
  });

  test("never sends a stale secondaryEmployerName when the answer is no", () => {
    const payload = toEmploymentPayload({
      ...values,
      hasSecondaryEmployment: "no",
      secondaryEmploymentType: "mini_job",
      secondaryEmployerName: "stale GmbH",
    });
    expect(payload.hasSecondaryEmployment).toBe(false);
    expect(payload.secondaryEmployerName).toBeNull();
  });

  test("never sends a secondaryEmployerName while no type is selected", () => {
    const payload = toEmploymentPayload({
      ...values,
      hasSecondaryEmployment: "yes",
      secondaryEmploymentType: "",
      secondaryEmployerName: "stale GmbH",
    });
    expect(payload.secondaryEmployerName).toBeNull();
  });

  test("keeps the three employer-like fields separate", () => {
    const payload = toEmploymentPayload({
      ...values,
      currentStatus: "employed",
      currentEmployerName: "Haupt GmbH",
      apprenticeshipCompanyName: "stale Azubi AG",
      hasSecondaryEmployment: "yes",
      secondaryEmploymentType: "short_term",
      secondaryEmployerName: "Neben GmbH",
    });
    expect(payload.currentEmployerName).toBe("Haupt GmbH");
    expect(payload.apprenticeshipCompanyName).toBeNull();
    expect(payload.secondaryEmployerName).toBe("Neben GmbH");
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

// ---------------------------------------------------------------------
// T2
// ---------------------------------------------------------------------

function issuesFor(values: Partial<EmploymentFormValues>, context = CONTEXT) {
  const result = createEmploymentSchema(context).safeParse({ ...basePayload, ...values });
  if (result.success) return {};
  return Object.fromEntries(result.error.issues.map((issue) => [issue.path.join("."), issue.message]));
}

describe("T2 — Hauptbeschäftigung / Werkstudent", () => {
  test("employed requires the employer", () => {
    expect(issuesFor({ currentEmployerName: "" }).currentEmployerName).toBe(
      "Bitte geben Sie den Namen Ihres Arbeitgebers ein.",
    );
    expect(issuesFor({ currentEmployerName: "   " }).currentEmployerName).toBeDefined();
  });

  test("employed requires Beschäftigungsumfang Vollzeit/Teilzeit", () => {
    expect(issuesFor({ currentEmploymentType: "" }).currentEmploymentType).toBe(
      "Bitte wählen Sie den Beschäftigungsumfang aus.",
    );
    expect(issuesFor({ currentEmploymentType: "minijob" }).currentEmploymentType).toBeDefined();
    expect(issuesFor({ currentEmploymentType: "part_time" })).toEqual({});
  });

  test("working_student requires the employer but no employment type", () => {
    expect(
      issuesFor({ currentStatus: "working_student", currentEmploymentType: "" }),
    ).toEqual({});
    expect(
      issuesFor({ currentStatus: "working_student", currentEmployerName: "" }).currentEmployerName,
    ).toBeDefined();
  });

  test("other statuses do not require an employer", () => {
    expect(issuesFor({ currentStatus: "job_seeking", currentEmployerName: "", currentEmploymentType: "" })).toEqual({});
  });

  test("employer is limited to 100 characters", () => {
    expect(issuesFor({ currentEmployerName: "x".repeat(100) })).toEqual({});
    expect(issuesFor({ currentEmployerName: "x".repeat(101) }).currentEmployerName).toBeDefined();
  });
});

describe("T2 — Vorbeschäftigung über Personaldienstleister", () => {
  const ja = {
    hadTempAgencyEmployment18m: "yes",
    priorAgencyEmployerName: "Zeitarbeit AG",
    priorAgencyFrom: "2025-09-01",
    priorAgencyTo: "2026-03-31",
    priorAgencyClientName: "Kunde GmbH",
  };

  test("the answer itself is required", () => {
    expect(issuesFor({ hadTempAgencyEmployment18m: "" }).hadTempAgencyEmployment18m).toBeDefined();
  });

  test("Ja with complete details is valid", () => {
    expect(issuesFor(ja)).toEqual({});
  });

  test.each(["priorAgencyEmployerName", "priorAgencyFrom", "priorAgencyTo", "priorAgencyClientName"])(
    "Ja requires %s",
    (field) => {
      expect(issuesFor({ ...ja, [field]: "" })[field]).toBeDefined();
    },
  );

  test("Nein ignores stale details (no validation of hidden fields)", () => {
    expect(
      issuesFor({ ...ja, hadTempAgencyEmployment18m: "no", priorAgencyTo: "2099-01-01" }),
    ).toEqual({});
  });

  test("von after bis is rejected; von = bis is accepted", () => {
    expect(issuesFor({ ...ja, priorAgencyFrom: "2026-04-01" }).priorAgencyFrom).toBe(
      "Das Beginndatum darf nicht nach dem Enddatum liegen.",
    );
    expect(issuesFor({ ...ja, priorAgencyFrom: "2026-03-31" })).toEqual({});
  });

  test("bis = today (Berlin) is accepted; tomorrow is rejected", () => {
    expect(issuesFor({ ...ja, priorAgencyTo: "2026-08-06" })).toEqual({});
    expect(issuesFor({ ...ja, priorAgencyTo: "2026-08-07" }).priorAgencyTo).toBe(
      "Das Enddatum darf nicht in der Zukunft liegen.",
    );
  });

  test("exact 18-month boundary: bis on the window start is accepted, one day earlier is rejected", () => {
    // today 2026-08-06 -> window start 2025-02-06
    expect(
      issuesFor({ ...ja, priorAgencyFrom: "2024-01-01", priorAgencyTo: "2025-02-06" }),
    ).toEqual({});
    expect(
      issuesFor({ ...ja, priorAgencyFrom: "2024-01-01", priorAgencyTo: "2025-02-05" }).priorAgencyTo,
    ).toBe(
      "Der maßgebliche Zeitraum der letzten 18 Monate beginnt am 06.02.2025. Der angegebene Zeitraum liegt davor – bitte aktualisieren Sie Ihre Angabe.",
    );
  });

  test("month-end clamped window start (today 2026-08-31 -> 2025-02-28)", () => {
    const context = { today: "2026-08-31", year: 2026 };
    expect(issuesFor({ ...ja, priorAgencyFrom: "2025-01-01", priorAgencyTo: "2025-02-28" }, context)).toEqual({});
    expect(
      issuesFor({ ...ja, priorAgencyFrom: "2025-01-01", priorAgencyTo: "2025-02-27" }, context).priorAgencyTo,
    ).toBeDefined();
  });

  test("invalid calendar dates are rejected", () => {
    expect(issuesFor({ ...ja, priorAgencyFrom: "2025-02-30" }).priorAgencyFrom).toBe(
      "Bitte geben Sie ein gültiges Datum ein.",
    );
    expect(issuesFor({ ...ja, priorAgencyTo: "31.03.2026" }).priorAgencyTo).toBe(
      "Bitte geben Sie ein gültiges Datum ein.",
    );
  });
});

describe("T2 — Kurzfristige Beschäftigung (year-bound)", () => {
  test("the answer is required and the message names the year", () => {
    expect(issuesFor({ hadShortTermEmploymentThisYear: "" }).hadShortTermEmploymentThisYear).toBe(
      "Bitte geben Sie an, ob Sie im Jahr 2026 bereits kurzfristig beschäftigt waren.",
    );
    expect(
      issuesFor({ hadShortTermEmploymentThisYear: "" }, { today: "2027-01-01", year: 2027 })
        .hadShortTermEmploymentThisYear,
    ).toContain("2027");
  });

  test("Ja requires 1..366 whole days", () => {
    const ja = { hadShortTermEmploymentThisYear: "yes" };
    expect(issuesFor({ ...ja, shortTermEmploymentDays: "" }).shortTermEmploymentDays).toBe(
      "Bitte geben Sie die Anzahl der Tage ein.",
    );
    for (const bad of ["0", "367", "1.5", "-3", "abc", "1e2"]) {
      expect(issuesFor({ ...ja, shortTermEmploymentDays: bad }).shortTermEmploymentDays).toBe(
        "Bitte geben Sie eine ganze Zahl zwischen 1 und 366 ein.",
      );
    }
    expect(issuesFor({ ...ja, shortTermEmploymentDays: "1" })).toEqual({});
    expect(issuesFor({ ...ja, shortTermEmploymentDays: "366" })).toEqual({});
  });

  test("Nein ignores a stale days value", () => {
    expect(issuesFor({ hadShortTermEmploymentThisYear: "no", shortTermEmploymentDays: "999" })).toEqual({});
  });

  test("the existing short_term Nebenbeschäftigung type does not answer the year-bound question", () => {
    expect(
      issuesFor({
        hasSecondaryEmployment: "yes",
        secondaryEmploymentType: "short_term",
        hadShortTermEmploymentThisYear: "",
      }).hadShortTermEmploymentThisYear,
    ).toBeDefined();
  });
});

describe("T2 — toEmploymentPayload", () => {
  test("maps every T2 field and stores the asked-for year for both Ja and Nein", () => {
    expect(
      toEmploymentPayloadForYear(
        {
          ...basePayload,
          hadTempAgencyEmployment18m: "yes",
          priorAgencyEmployerName: "Zeitarbeit AG",
          priorAgencyFrom: "2025-09-01",
          priorAgencyTo: "2026-03-31",
          priorAgencyClientName: "Kunde GmbH",
          hadShortTermEmploymentThisYear: "yes",
          shortTermEmploymentDays: "20",
        },
        2026,
      ),
    ).toMatchObject({
      currentEmployerName: "Beispiel GmbH",
      currentEmploymentType: "full_time",
      hadTempAgencyEmployment18m: true,
      priorAgencyEmployerName: "Zeitarbeit AG",
      priorAgencyFrom: "2025-09-01",
      priorAgencyTo: "2026-03-31",
      priorAgencyClientName: "Kunde GmbH",
      hadShortTermEmploymentThisYear: true,
      shortTermEmploymentDays: 20,
      shortTermEmploymentYear: 2026,
    });
    expect(toEmploymentPayloadForYear(basePayload, 2027)).toMatchObject({
      hadShortTermEmploymentThisYear: false,
      shortTermEmploymentDays: null,
      shortTermEmploymentYear: 2027,
    });
  });

  test("Nein clears the agency details and the short-term days", () => {
    const payload = toEmploymentPayload({
      ...basePayload,
      hadTempAgencyEmployment18m: "no",
      priorAgencyEmployerName: "stale",
      priorAgencyFrom: "2025-01-01",
      priorAgencyTo: "2025-02-01",
      priorAgencyClientName: "stale",
      hadShortTermEmploymentThisYear: "no",
      shortTermEmploymentDays: "12",
    });
    expect(payload).toMatchObject({
      hadTempAgencyEmployment18m: false,
      priorAgencyEmployerName: null,
      priorAgencyFrom: null,
      priorAgencyTo: null,
      priorAgencyClientName: null,
      shortTermEmploymentDays: null,
    });
  });

  test("working_student keeps the employer and drops the employment type; other statuses drop both", () => {
    expect(
      toEmploymentPayload({ ...basePayload, currentStatus: "working_student" }),
    ).toMatchObject({ currentEmployerName: "Beispiel GmbH", currentEmploymentType: null });
    expect(toEmploymentPayload({ ...basePayload, currentStatus: "job_seeking" })).toMatchObject({
      currentEmployerName: null,
      currentEmploymentType: null,
    });
  });
});
