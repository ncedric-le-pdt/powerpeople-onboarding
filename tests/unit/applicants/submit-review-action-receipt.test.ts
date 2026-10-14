import { beforeEach, describe, expect, test, vi } from "vitest";

// EIN-02: after a successful submission the Einreichungsnachweis is generated AFTER the response.
// The applicant's result never depends on it; nothing about the PDF is returned to the applicant.
vi.mock("server-only", () => ({}));

const { cookieGet, verifyMock, loadDraftMock, submitMock, afterMock, generateMock } = vi.hoisted(() => ({
  cookieGet: vi.fn(),
  verifyMock: vi.fn(),
  loadDraftMock: vi.fn(),
  submitMock: vi.fn(),
  afterMock: vi.fn(),
  generateMock: vi.fn(),
}));

vi.mock("next/headers", () => ({ cookies: async () => ({ get: cookieGet }) }));
vi.mock("next/server", () => ({ after: afterMock }));
vi.mock("@/lib/applicants/session-verification", () => ({ verifyApplicantSession: verifyMock }));
vi.mock("@/lib/applicants/review-service", () => ({
  FORM_OUTDATED_MESSAGE: "form-outdated-message",
  loadReviewDraft: loadDraftMock,
  submitApplicantOnboarding: submitMock,
}));
vi.mock("@/lib/receipt/receipt-service", () => ({ generateSubmissionReceipt: generateMock }));

const { submitReviewAction } = await import("@/app/onboarding/[resumeTokenId]/review/actions");
const { CURRENT_FORM_CATALOG, ONBOARDING_FORM_VERSION } = await import("@/lib/onboarding/form-catalog");
const { catalogSha256 } = await import("@/lib/onboarding/form-catalog-hash");

const RENDERED = {
  formVersion: ONBOARDING_FORM_VERSION,
  catalogSha256: catalogSha256(CURRENT_FORM_CATALOG),
  reviewedAccountSha256: "b".repeat(64),
  reviewedBankSha256: "c".repeat(64),
};
const TOKEN_ID = "88888888-8888-4888-8888-888888888888";
const INPUT = { informationCorrect: true, privacyNoticeAcknowledged: true, documentAuthenticityConfirmed: false };

beforeEach(() => {
  vi.resetAllMocks();
  cookieGet.mockReturnValue({ value: "raw-token" });
  verifyMock.mockResolvedValue({ valid: true, applicantId: "session-applicant" });
  loadDraftMock.mockResolvedValue({ hasQualifyingDocument: false, employmentNeedsAttention: false });
  generateMock.mockResolvedValue({ status: "finalized", receiptId: "r1" });
});

describe("receipt generation after a submission", () => {
  test("is scheduled after the response for the session's applicant, and only then runs", async () => {
    submitMock.mockResolvedValue({ success: true, status: "submitted", submittedAt: "2026-10-14T08:30:00Z" });

    const result = await submitReviewAction(TOKEN_ID, INPUT, RENDERED);

    expect(result).toEqual({ success: true, status: "submitted", submittedAt: "2026-10-14T08:30:00Z" });
    expect(afterMock).toHaveBeenCalledTimes(1);
    expect(generateMock).not.toHaveBeenCalled(); // not before the response
    await afterMock.mock.calls[0][0]();
    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(generateMock).toHaveBeenCalledWith("session-applicant");
  });

  test("the applicant's result carries nothing about the receipt", async () => {
    submitMock.mockResolvedValue({ success: true, status: "submitted", submittedAt: null });
    const result = await submitReviewAction(TOKEN_ID, INPUT, RENDERED);
    expect(Object.keys(result).sort()).toEqual(["status", "submittedAt", "success"]);
  });

  test("a failed generation cannot turn a successful submission into a failure", async () => {
    submitMock.mockResolvedValue({ success: true, status: "submitted", submittedAt: null });
    generateMock.mockResolvedValue({ status: "failed", failureCode: "render_failed" });

    const result = await submitReviewAction(TOKEN_ID, INPUT, RENDERED);
    await afterMock.mock.calls[0][0]();

    expect(result).toMatchObject({ success: true, status: "submitted" });
  });

  test("when `after` is unavailable the submission still succeeds (the recovery sweep covers it)", async () => {
    submitMock.mockResolvedValue({ success: true, status: "submitted", submittedAt: null });
    afterMock.mockImplementation(() => {
      throw new Error("after called outside a request scope");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(submitReviewAction(TOKEN_ID, INPUT, RENDERED)).resolves.toMatchObject({ success: true });
  });

  test("a refused submission schedules nothing", async () => {
    submitMock.mockResolvedValue({ success: false, error: "no", code: "review_outdated" });
    await submitReviewAction(TOKEN_ID, INPUT, RENDERED);
    expect(afterMock).not.toHaveBeenCalled();
  });

  test("an invalid session schedules nothing and submits nothing", async () => {
    verifyMock.mockResolvedValue({ valid: false });
    await submitReviewAction(TOKEN_ID, INPUT, RENDERED);
    expect(submitMock).not.toHaveBeenCalled();
    expect(afterMock).not.toHaveBeenCalled();
  });
});
