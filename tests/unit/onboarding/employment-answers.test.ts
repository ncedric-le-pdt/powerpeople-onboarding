import { describe, expect, test } from "vitest";
import {
  employmentNeedsRevisitToday,
  isEmploymentAnswersComplete,
  isPriorAgencyOutsideWindow,
  isSecondaryReconfirmationNeeded,
  isShortTermAnswerStale,
  toEmploymentFormValues,
  type StoredEmploymentAnswers,
} from "@/lib/onboarding/employment-answers";

// Pure-logic cases. Correspondence with the database predicate itself is
// pinned against the real database in
// tests/integration/database/employment-answers-parity.test.ts.

const complete: StoredEmploymentAnswers = {
  currentStatus: "employed",
  otherCurrentStatus: null,
  desiredStartDate: null,
  hasSecondaryEmployment: false,
  secondaryEmploymentConfirmed: true,
  secondaryEmploymentType: null,
  secondaryEmploymentOther: null,
  secondaryEmployerName: null,
  apprenticeshipCompanyName: null,
  currentEmployerName: "Beispiel GmbH",
  currentEmploymentType: "full_time",
  hadTempAgencyEmployment18m: false,
  priorAgencyEmployerName: null,
  priorAgencyFrom: null,
  priorAgencyTo: null,
  priorAgencyClientName: null,
  hadShortTermEmploymentThisYear: false,
  shortTermEmploymentDays: null,
  shortTermEmploymentYear: 2026,
};

const agencyJa: Partial<StoredEmploymentAnswers> = {
  hadTempAgencyEmployment18m: true,
  priorAgencyEmployerName: "ZA AG",
  priorAgencyFrom: "2025-01-01",
  priorAgencyTo: "2025-03-31",
  priorAgencyClientName: "Kunde",
};

describe("isEmploymentAnswersComplete", () => {
  test("complete on the year it was answered for, incomplete after New Year", () => {
    expect(isEmploymentAnswersComplete(complete, "2026-12-31")).toBe(true);
    expect(isEmploymentAnswersComplete(complete, "2027-01-01")).toBe(false);
  });

  test("a legacy-complete applicant (no T2 answers) is incomplete", () => {
    expect(
      isEmploymentAnswersComplete(
        {
          ...complete,
          currentEmployerName: null,
          currentEmploymentType: null,
          hadTempAgencyEmployment18m: null,
          hadShortTermEmploymentThisYear: null,
          shortTermEmploymentYear: null,
        },
        "2026-10-06",
      ),
    ).toBe(false);
  });

  test("Werkstudent needs only the employer", () => {
    const werkstudent = { ...complete, currentStatus: "working_student", currentEmploymentType: null };
    expect(isEmploymentAnswersComplete(werkstudent, "2026-10-06")).toBe(true);
    expect(isEmploymentAnswersComplete({ ...werkstudent, currentEmployerName: " " }, "2026-10-06")).toBe(false);
  });

  test("the 18-month window is NOT re-checked (same as the database predicate), bis <= today is", () => {
    const answers = { ...complete, ...agencyJa };
    // 2025-03-31 is long outside the window of 2026-12-31, still complete.
    expect(isEmploymentAnswersComplete(answers, "2026-12-31")).toBe(true);
    expect(isEmploymentAnswersComplete(answers, "2025-03-30")).toBe(false);
  });

  test("a typed Nebenbeschäftigung needs the employer name; a stored name only counts while answered", () => {
    const typed = { ...complete, hasSecondaryEmployment: true, secondaryEmploymentType: "mini_job" };
    expect(isEmploymentAnswersComplete(typed, "2026-10-06")).toBe(false);
    expect(isEmploymentAnswersComplete({ ...typed, secondaryEmployerName: "   " }, "2026-10-06")).toBe(false);
    expect(isEmploymentAnswersComplete({ ...typed, secondaryEmployerName: "Nebenjob GmbH" }, "2026-10-06")).toBe(true);
    // hasSecondaryEmployment true without a type is incomplete even with a stale name.
    expect(
      isEmploymentAnswersComplete(
        { ...complete, hasSecondaryEmployment: true, secondaryEmployerName: "stale GmbH" },
        "2026-10-06",
      ),
    ).toBe(false);
    // "Nein" never needs it, and never fails because of a leftover value.
    expect(isEmploymentAnswersComplete({ ...complete, secondaryEmployerName: "stale GmbH" }, "2026-10-06")).toBe(true);
  });

  test("an in-progress applicant with a historical typed Nebenbeschäftigung but no name must revisit Beschäftigung", () => {
    const historical = { ...complete, hasSecondaryEmployment: true, secondaryEmploymentType: "full_time" };
    expect(employmentNeedsRevisitToday(historical, "2026-10-06")).toBe(true);
  });

  test("short-term Ja requires days", () => {
    expect(
      isEmploymentAnswersComplete(
        { ...complete, hadShortTermEmploymentThisYear: true, shortTermEmploymentDays: null },
        "2026-10-06",
      ),
    ).toBe(false);
    expect(
      isEmploymentAnswersComplete(
        { ...complete, hadShortTermEmploymentThisYear: true, shortTermEmploymentDays: 366 },
        "2026-10-06",
      ),
    ).toBe(true);
  });
});

describe("isShortTermAnswerStale", () => {
  test("only an existing answer for another year is stale", () => {
    expect(isShortTermAnswerStale(complete, 2026)).toBe(false);
    expect(isShortTermAnswerStale(complete, 2027)).toBe(true);
    expect(
      isShortTermAnswerStale(
        { ...complete, hadShortTermEmploymentThisYear: null, shortTermEmploymentYear: null },
        2027,
      ),
    ).toBe(false);
  });
});

describe("isPriorAgencyOutsideWindow", () => {
  test("a saved Ja period ending before the rolling window start is outside", () => {
    const answers = { ...complete, ...agencyJa, priorAgencyTo: "2025-04-06" };
    expect(isPriorAgencyOutsideWindow(answers, "2026-10-06")).toBe(false); // window start 2025-04-06
    expect(isPriorAgencyOutsideWindow(answers, "2026-10-07")).toBe(true);
    expect(isPriorAgencyOutsideWindow({ ...answers, hadTempAgencyEmployment18m: false }, "2027-10-07")).toBe(false);
  });
});

describe("toEmploymentFormValues", () => {
  test("null draft -> all empty", () => {
    const values = toEmploymentFormValues(null, 2026);
    expect(Object.values(values).every((value) => value === "")).toBe(true);
  });

  test("restores every saved T2 answer for the current year", () => {
    expect(
      toEmploymentFormValues(
        { ...complete, ...agencyJa, hadShortTermEmploymentThisYear: true, shortTermEmploymentDays: 12 },
        2026,
      ),
    ).toMatchObject({
      currentStatus: "employed",
      currentEmployerName: "Beispiel GmbH",
      currentEmploymentType: "full_time",
      hasSecondaryEmployment: "no",
      hadTempAgencyEmployment18m: "yes",
      priorAgencyEmployerName: "ZA AG",
      priorAgencyFrom: "2025-01-01",
      priorAgencyTo: "2025-03-31",
      priorAgencyClientName: "Kunde",
      hadShortTermEmploymentThisYear: "yes",
      shortTermEmploymentDays: "12",
    });
  });

  test("resume prefills the stored Nebenbeschäftigung employer, including a historical full_time type", () => {
    expect(
      toEmploymentFormValues(
        {
          ...complete,
          hasSecondaryEmployment: true,
          secondaryEmploymentType: "part_time",
          secondaryEmployerName: "Nebenjob GmbH",
        },
        2026,
      ),
    ).toMatchObject({
      hasSecondaryEmployment: "yes",
      secondaryEmploymentType: "part_time",
      secondaryEmployerName: "Nebenjob GmbH",
    });
    // A historical full_time row is carried through unchanged (never converted).
    expect(
      toEmploymentFormValues({ ...complete, hasSecondaryEmployment: true, secondaryEmploymentType: "full_time" }, 2026),
    ).toMatchObject({ secondaryEmploymentType: "full_time", secondaryEmployerName: "" });
  });

  test("a previous year's short-term answer is NOT prefilled (Dec -> Jan)", () => {
    const values = toEmploymentFormValues(
      { ...complete, hadShortTermEmploymentThisYear: true, shortTermEmploymentDays: 12, shortTermEmploymentYear: 2026 },
      2027,
    );
    expect(values.hadShortTermEmploymentThisYear).toBe("");
    expect(values.shortTermEmploymentDays).toBe("");
    // Everything else is still restored.
    expect(values.currentEmployerName).toBe("Beispiel GmbH");
  });

  test("a drifted Vorbeschäftigung Ja answer is kept as saved, never turned into Nein", () => {
    const values = toEmploymentFormValues({ ...complete, ...agencyJa }, 2027);
    expect(values.hadTempAgencyEmployment18m).toBe("yes");
    expect(values.priorAgencyTo).toBe("2025-03-31");
  });
});

describe("employmentNeedsRevisitToday (T2 in-progress Review decision) vs persisted completeness (T1 twin)", () => {
  // today 2026-10-06 -> rolling window start 2025-04-06
  const today = "2026-10-06";
  const withPeriodEndingOn = (to: string) => ({
    ...complete,
    ...agencyJa,
    priorAgencyFrom: "2024-01-01",
    priorAgencyTo: to,
  });

  test("Ja period still inside the window: complete and no revisit needed", () => {
    const answers = withPeriodEndingOn("2026-01-31");
    expect(isEmploymentAnswersComplete(answers, today)).toBe(true);
    expect(employmentNeedsRevisitToday(answers, today)).toBe(false);
  });

  test("boundary: a period ending exactly on the window start has not drifted", () => {
    const answers = withPeriodEndingOn("2025-04-06");
    expect(isPriorAgencyOutsideWindow(answers, today)).toBe(false);
    expect(employmentNeedsRevisitToday(answers, today)).toBe(false);
  });

  test("Ja period now completely outside the window: still complete under the T1 contract, but needs a revisit", () => {
    const answers = withPeriodEndingOn("2025-04-05");
    // The persisted-answer predicate (database twin) deliberately ignores drift…
    expect(isEmploymentAnswersComplete(answers, today)).toBe(true);
    // …the in-progress Review decision does not.
    expect(employmentNeedsRevisitToday(answers, today)).toBe(true);
  });

  test("Nein is never affected by the window", () => {
    expect(employmentNeedsRevisitToday(complete, today)).toBe(false);
  });

  test("incomplete persisted answers (e.g. a previous year's short-term answer) also need a revisit", () => {
    expect(employmentNeedsRevisitToday({ ...complete, shortTermEmploymentYear: 2025 }, today)).toBe(true);
    expect(
      employmentNeedsRevisitToday({ ...complete, hadTempAgencyEmployment18m: null }, today),
    ).toBe(true);
  });
});

describe("Nebenbeschäftigung reconfirmation (question reworded to \"Üben Sie aktuell eine Nebenbeschäftigung aus?\")", () => {
  const TODAY = "2026-11-05";
  const typedYes: StoredEmploymentAnswers = {
    ...complete,
    hasSecondaryEmployment: true,
    secondaryEmploymentType: "mini_job",
    secondaryEmployerName: "Nebenjob GmbH",
  };
  const year = Number(TODAY.slice(0, 4));
  const withYear = (a: StoredEmploymentAnswers): StoredEmploymentAnswers => ({
    ...a,
    hadShortTermEmploymentThisYear: false,
    shortTermEmploymentYear: year,
  });

  test("a confirmed Ja is complete", () => {
    expect(isEmploymentAnswersComplete(withYear({ ...typedYes, secondaryEmploymentConfirmed: true }), TODAY)).toBe(true);
  });

  test("an old Ja without confirmation is incomplete and needs a revisit - the stored answer is not changed", () => {
    const old = withYear({ ...typedYes, secondaryEmploymentConfirmed: false });
    expect(isEmploymentAnswersComplete(old, TODAY)).toBe(false);
    expect(employmentNeedsRevisitToday(old, TODAY)).toBe(true);
    expect(isSecondaryReconfirmationNeeded(old)).toBe(true);
    expect(old.hasSecondaryEmployment).toBe(true);
  });

  test("Nein needs no reconfirmation, confirmed or not", () => {
    for (const confirmed of [true, false]) {
      const no = withYear({ ...complete, hasSecondaryEmployment: false, secondaryEmploymentConfirmed: confirmed });
      expect(isEmploymentAnswersComplete(no, TODAY)).toBe(true);
      expect(isSecondaryReconfirmationNeeded(no)).toBe(false);
    }
  });

  test("an unanswered question (null) is not a reconfirmation case but stays incomplete", () => {
    const unanswered = withYear({ ...complete, hasSecondaryEmployment: null, secondaryEmploymentConfirmed: false });
    expect(isSecondaryReconfirmationNeeded(unanswered)).toBe(false);
    expect(isEmploymentAnswersComplete(unanswered, TODAY)).toBe(false);
  });

  test("form defaults: an old Ja is NOT prefilled; everything else is", () => {
    const old = toEmploymentFormValues({ ...typedYes, secondaryEmploymentConfirmed: false }, year);
    expect(old.hasSecondaryEmployment).toBe("");
    expect(old.secondaryEmploymentType).toBe("mini_job");
    expect(old.secondaryEmployerName).toBe("Nebenjob GmbH");
    expect(toEmploymentFormValues({ ...typedYes, secondaryEmploymentConfirmed: true }, year).hasSecondaryEmployment).toBe("yes");
    expect(toEmploymentFormValues({ ...complete, hasSecondaryEmployment: false, secondaryEmploymentConfirmed: false }, year).hasSecondaryEmployment).toBe("no");
    expect(toEmploymentFormValues(null, year).hasSecondaryEmployment).toBe("");
  });
});
