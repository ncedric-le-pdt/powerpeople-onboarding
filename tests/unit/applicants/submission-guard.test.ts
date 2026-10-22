import { beforeEach, describe, expect, test, vi } from "vitest";

// The application-side twin of the database gates: it must refuse a first submission of an in-progress
// applicant whose Steuer-ID question is unanswered or whose old Nebenbeschäftigung Ja is unconfirmed, and it
// must never touch anyone who is no longer in progress.
vi.mock("server-only", () => ({}));

const { statusMock, loadBankMock, loadEmploymentMock, adminMock } = vi.hoisted(() => ({
  statusMock: vi.fn(),
  loadBankMock: vi.fn(),
  loadEmploymentMock: vi.fn(),
  adminMock: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: adminMock }));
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
  adminMock
    .mockReset()
    .mockImplementation(() => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: statusMock }) }) }) }));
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

  test("a missing applicant is not the guard's business: nothing to refuse, the database answers P0002", async () => {
    statusMock.mockResolvedValue({ data: null, error: null });
    expect(await findApplicationGateRefusal("a")).toBeNull();
    expect(loadBankMock).not.toHaveBeenCalled();
    expect(loadEmploymentMock).not.toHaveBeenCalled();
  });
});

describe("findApplicationGateRefusal — fails closed when it cannot judge a first submission", () => {
  test("a failed status read never lets the submission through unchecked", async () => {
    statusMock.mockResolvedValue({ data: null, error: { code: "57014", message: "statement timeout" } });
    expect(await findApplicationGateRefusal("a")).toBe("unavailable");
    expect(loadBankMock).not.toHaveBeenCalled();
  });

  test("a failed status read is 'unavailable' even if data came back alongside the error", async () => {
    statusMock.mockResolvedValue({ data: { status: "submitted" }, error: { code: "x" } });
    expect(await findApplicationGateRefusal("a")).toBe("unavailable");
  });

  test("a status read that throws is caught: 'unavailable'", async () => {
    statusMock.mockRejectedValue(new Error("connection reset"));
    expect(await findApplicationGateRefusal("a")).toBe("unavailable");
  });

  test("an admin client that cannot be created is caught: 'unavailable'", async () => {
    adminMock.mockImplementation(() => {
      throw new Error("missing service credentials");
    });
    expect(await findApplicationGateRefusal("a")).toBe("unavailable");
    expect(statusMock).not.toHaveBeenCalled();
  });

  test("an in-progress applicant whose bank draft cannot be read is 'unavailable'", async () => {
    loadBankMock.mockResolvedValue(null);
    expect(await findApplicationGateRefusal("a")).toBe("unavailable");
  });

  test("an in-progress applicant whose employment draft cannot be read is 'unavailable'", async () => {
    loadEmploymentMock.mockResolvedValue(null);
    expect(await findApplicationGateRefusal("a")).toBe("unavailable");
  });

  test("a draft loader that throws is caught: 'unavailable'", async () => {
    loadBankMock.mockRejectedValue(new Error("boom"));
    expect(await findApplicationGateRefusal("a")).toBe("unavailable");
    loadBankMock.mockResolvedValue({ taxIdProvidedToOtherEmployer: false });
    loadEmploymentMock.mockRejectedValue(new Error("boom"));
    expect(await findApplicationGateRefusal("a")).toBe("unavailable");
  });

  test("an unreadable draft is 'unavailable' even when the other draft would already be a refusal", async () => {
    loadBankMock.mockResolvedValue({ taxIdProvidedToOtherEmployer: null });
    loadEmploymentMock.mockResolvedValue(null);
    expect(await findApplicationGateRefusal("a")).toBe("unavailable");
  });

  test.each(["submitted", "completed", "archived"])(
    "a verified %s applicant keeps the idempotent behaviour even if the drafts are unreadable",
    async (status) => {
      statusMock.mockResolvedValue({ data: { status }, error: null });
      loadBankMock.mockResolvedValue(null);
      loadEmploymentMock.mockResolvedValue(null);
      expect(await findApplicationGateRefusal("a")).toBeNull();
      expect(loadBankMock).not.toHaveBeenCalled();
      expect(loadEmploymentMock).not.toHaveBeenCalled();
    },
  );

  test("the specific refusals are unchanged and still take effect when both drafts are readable", async () => {
    loadBankMock.mockResolvedValue({ taxIdProvidedToOtherEmployer: null });
    expect(await findApplicationGateRefusal("a")).toBe("tax_question");
    loadBankMock.mockResolvedValue({ taxIdProvidedToOtherEmployer: false });
    loadEmploymentDraft_ok({ hasSecondaryEmployment: true, secondaryEmploymentType: "mini_job", secondaryEmployerName: "X GmbH", secondaryEmploymentConfirmed: false });
    expect(await findApplicationGateRefusal("a")).toBe("employment");
  });

  test("the guard never logs or returns applicant data", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    statusMock.mockRejectedValue(new Error("secret-applicant@example.invalid failed"));
    expect(await findApplicationGateRefusal("applicant-with-pii-id")).toBe("unavailable");
    expect(JSON.stringify(spy.mock.calls)).not.toMatch(/secret-applicant|applicant-with-pii-id/);
    spy.mockRestore();
  });
});
