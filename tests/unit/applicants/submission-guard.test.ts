import { beforeEach, describe, expect, test, vi } from "vitest";

// The application-side twin of the database gates: it must refuse a first submission of an in-progress
// applicant whose Steuer-ID question is unanswered or whose old Nebenbeschäftigung Ja is unconfirmed, and it
// must never touch anyone who is no longer in progress.
vi.mock("server-only", () => ({}));

const { statusMock, loadBankMock, loadEmploymentMock } = vi.hoisted(() => ({
  statusMock: vi.fn(),
  loadBankMock: vi.fn(),
  loadEmploymentMock: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: statusMock }) }) }) }),
}));
vi.mock("@/lib/applicants/profile-service", () => ({
  loadBankDetailsDraft: loadBankMock,
  loadEmploymentDraft: loadEmploymentMock,
}));

const { findApplicationGateRefusal } = await import("@/lib/applicants/submission-guard");

const year = new Date().getFullYear();
const completeEmployment = {
  currentStatus: "job_seeking",
  otherCurrentStatus: null,
  desiredStartDate: null,
  hasSecondaryEmployment: false,
  secondaryEmploymentConfirmed: false,
  secondaryEmploymentType: null,
  secondaryEmploymentOther: null,
  secondaryEmployerName: null,
  apprenticeshipCompanyName: null,
  currentEmployerName: null,
  currentEmploymentType: null,
  hadTempAgencyEmployment18m: false,
  priorAgencyEmployerName: null,
  priorAgencyFrom: null,
  priorAgencyTo: null,
  priorAgencyClientName: null,
  hadShortTermEmploymentThisYear: false,
  shortTermEmploymentDays: null,
  shortTermEmploymentYear: year,
};

beforeEach(() => {
  statusMock.mockReset().mockResolvedValue({ data: { status: "in_progress" }, error: null });
  loadBankMock.mockReset().mockResolvedValue({ taxIdProvidedToOtherEmployer: false });
  loadEmploymentDraft_ok();
});
function loadEmploymentDraft_ok(overrides: Record<string, unknown> = {}) {
  loadEmploymentMock.mockReset().mockResolvedValue({ ...completeEmployment, ...overrides });
}

describe("findApplicationGateRefusal", () => {
  test("nothing to refuse: answered tax question, Nein", async () => {
    expect(await findApplicationGateRefusal("a")).toBeNull();
  });

  test("Nein and Ja are both answers; an unanswered (null) tax question is refused", async () => {
    for (const answer of [true, false]) {
      loadBankMock.mockResolvedValue({ taxIdProvidedToOtherEmployer: answer });
      expect(await findApplicationGateRefusal("a")).toBeNull();
    }
    loadBankMock.mockResolvedValue({ taxIdProvidedToOtherEmployer: null });
    expect(await findApplicationGateRefusal("a")).toBe("tax_question");
  });

  test("an old, unconfirmed Nebenbeschäftigung Ja is refused; once confirmed it passes; Nein never needs it", async () => {
    const yes = { hasSecondaryEmployment: true, secondaryEmploymentType: "mini_job", secondaryEmployerName: "Nebenjob GmbH" };
    loadEmploymentDraft_ok({ ...yes, secondaryEmploymentConfirmed: false });
    expect(await findApplicationGateRefusal("a")).toBe("employment");
    loadEmploymentDraft_ok({ ...yes, secondaryEmploymentConfirmed: true });
    expect(await findApplicationGateRefusal("a")).toBeNull();
    loadEmploymentDraft_ok({ hasSecondaryEmployment: false, secondaryEmploymentConfirmed: false });
    expect(await findApplicationGateRefusal("a")).toBeNull();
  });

  test.each(["submitted", "completed", "archived"])("%s applicants are never re-evaluated (historical NULL stays valid)", async (status) => {
    statusMock.mockResolvedValue({ data: { status }, error: null });
    loadBankMock.mockResolvedValue({ taxIdProvidedToOtherEmployer: null });
    loadEmploymentDraft_ok({ hasSecondaryEmployment: true, secondaryEmploymentConfirmed: false });
    expect(await findApplicationGateRefusal("a")).toBeNull();
    expect(loadBankMock).not.toHaveBeenCalled();
  });

  test("an unreadable status or draft defers to the database instead of inventing a refusal", async () => {
    statusMock.mockResolvedValue({ data: null, error: { code: "x" } });
    expect(await findApplicationGateRefusal("a")).toBeNull();
    statusMock.mockResolvedValue({ data: { status: "in_progress" }, error: null });
    loadBankMock.mockResolvedValue(null);
    loadEmploymentMock.mockResolvedValue(null);
    expect(await findApplicationGateRefusal("a")).toBeNull();
  });
});
