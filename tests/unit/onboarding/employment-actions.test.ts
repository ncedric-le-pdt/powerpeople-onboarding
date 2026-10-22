import { beforeEach, describe, expect, test, vi } from "vitest";

// The Employment step's save action and the Nebenbeschäftigung reconfirmation: the answer is confirmed
// (secondary_employment_confirmed_at) ONLY by a form that identifies itself as the revised wording. A form rendered
// before the question was reworded (a stale browser tab), an older client or a tampered request still saves - but
// never confirms - so an old Ja stays unconfirmed and has to be answered again before the final submission.
const { cookiesMock, verifyMock, saveMock } = vi.hoisted(() => ({
  cookiesMock: vi.fn(),
  verifyMock: vi.fn(),
  saveMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: cookiesMock }));
vi.mock("@/lib/applicants/session-verification", () => ({ verifyApplicantSession: verifyMock }));
vi.mock("@/lib/applicants/profile-service", () => ({
  saveEmployment: saveMock,
  saveEmploymentCurrentStatus: vi.fn(),
  SHORT_TERM_YEAR_CHANGED_MESSAGE: "year changed",
}));

import { saveEmploymentAction } from "@/app/onboarding/[resumeTokenId]/employment/actions";
import { SECONDARY_QUESTION_VERSION } from "@/lib/onboarding/employment-options";
import { berlinYear } from "@/lib/utils/berlin-date";
import type { EmploymentFormValues } from "@/lib/onboarding/employment-schema";

const RESUME_TOKEN_ID = "11111111-1111-4111-8111-111111111111";
const APPLICANT_ID = "33333333-3333-4333-8333-333333333333";
const GENERIC = "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";
const YEAR = berlinYear(new Date());

const BASE: EmploymentFormValues = {
  currentStatus: "job_seeking",
  otherCurrentStatus: "",
  desiredStartDate: "",
  hasSecondaryEmployment: "no",
  secondaryEmploymentType: "",
  secondaryEmploymentOther: "",
  secondaryEmployerName: "",
  apprenticeshipCompanyName: "",
  currentEmployerName: "",
  currentEmploymentType: "",
  hadTempAgencyEmployment18m: "no",
  priorAgencyEmployerName: "",
  priorAgencyFrom: "",
  priorAgencyTo: "",
  priorAgencyClientName: "",
  hadShortTermEmploymentThisYear: "no",
  shortTermEmploymentDays: "",
};
const JA: EmploymentFormValues = {
  ...BASE,
  hasSecondaryEmployment: "yes",
  secondaryEmploymentType: "mini_job",
  secondaryEmployerName: "Nebenjob GmbH",
};

beforeEach(() => {
  cookiesMock.mockReset().mockResolvedValue({ get: (name: string) => (name === "pp_onboarding_v1" ? { value: "raw-token" } : undefined) });
  verifyMock.mockReset().mockResolvedValue({ valid: true, applicantId: APPLICANT_ID });
  saveMock.mockReset().mockResolvedValue({ success: true });
});

const confirmedFlag = () => saveMock.mock.calls[0][2];

describe("saveEmploymentAction — who may confirm the Nebenbeschäftigung answer", () => {
  test("revised form + Ja: saved and confirmed", async () => {
    expect(await saveEmploymentAction(RESUME_TOKEN_ID, JA, YEAR, SECONDARY_QUESTION_VERSION)).toEqual({ success: true });
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(saveMock.mock.calls[0][0]).toBe(APPLICANT_ID);
    expect(saveMock.mock.calls[0][1]).toMatchObject({ hasSecondaryEmployment: true, secondaryEmploymentType: "mini_job" });
    expect(confirmedFlag()).toEqual({ secondaryQuestionConfirmed: true });
  });

  test("revised form + Nein: saved and confirmed", async () => {
    expect(await saveEmploymentAction(RESUME_TOKEN_ID, BASE, YEAR, SECONDARY_QUESTION_VERSION)).toEqual({ success: true });
    expect(saveMock.mock.calls[0][1]).toMatchObject({ hasSecondaryEmployment: false });
    expect(confirmedFlag()).toEqual({ secondaryQuestionConfirmed: true });
  });

  test("old form + Ja, no marker (a stale tab or an older client calling with three arguments): saved, NOT confirmed", async () => {
    expect(await saveEmploymentAction(RESUME_TOKEN_ID, JA, YEAR)).toEqual({ success: true });
    expect(saveMock.mock.calls[0][1]).toMatchObject({ hasSecondaryEmployment: true });
    expect(confirmedFlag()).toEqual({ secondaryQuestionConfirmed: false });
  });

  test("missing marker + Nein: saved, not confirmed (nothing to reconfirm for a Nein)", async () => {
    await saveEmploymentAction(RESUME_TOKEN_ID, BASE, YEAR, undefined);
    expect(confirmedFlag()).toEqual({ secondaryQuestionConfirmed: false });
  });

  test.each([
    ["null", null],
    ["empty string", ""],
    ["the old wording's absence of a marker, as a string", "undefined"],
    ["another version", "secondary-employment-2026-01-01"],
    ["the right value with a trailing space", `${SECONDARY_QUESTION_VERSION} `],
    ["the right value in another case", SECONDARY_QUESTION_VERSION.toUpperCase()],
    ["a prefix of the right value", SECONDARY_QUESTION_VERSION.slice(0, -1)],
    ["a number", 2],
    ["true", true],
    ["an object", { version: SECONDARY_QUESTION_VERSION }],
    ["an array containing it", [SECONDARY_QUESTION_VERSION]],
  ])("invalid marker (%s) + Ja: saved, NOT confirmed", async (_label, marker) => {
    expect(await saveEmploymentAction(RESUME_TOKEN_ID, JA, YEAR, marker)).toEqual({ success: true });
    expect(confirmedFlag()).toEqual({ secondaryQuestionConfirmed: false });
  });

  test("a valid marker never rescues an invalid request: no explicit answer, nothing is saved or confirmed", async () => {
    const unanswered = { ...JA, hasSecondaryEmployment: "" };
    expect(await saveEmploymentAction(RESUME_TOKEN_ID, unanswered, YEAR, SECONDARY_QUESTION_VERSION)).toEqual({ success: false, error: GENERIC });
    const typeMissing = { ...JA, secondaryEmploymentType: "" };
    expect(await saveEmploymentAction(RESUME_TOKEN_ID, typeMissing, YEAR, SECONDARY_QUESTION_VERSION)).toEqual({ success: false, error: GENERIC });
    expect(saveMock).not.toHaveBeenCalled();
  });

  test("a valid marker without a valid applicant session confirms nothing", async () => {
    verifyMock.mockResolvedValue({ valid: false });
    expect(await saveEmploymentAction(RESUME_TOKEN_ID, JA, YEAR, SECONDARY_QUESTION_VERSION)).toEqual({ success: false, error: GENERIC });
    expect(saveMock).not.toHaveBeenCalled();
  });
});
