import { beforeEach, describe, expect, test, vi } from "vitest";

// T6: the Server Action adds no employment rule of its own. It derives the
// applicant from the verified session only and passes the database's
// stable result through.
vi.mock("server-only", () => ({}));

const { cookieGet, verifyMock, loadDraftMock, submitMock } = vi.hoisted(() => ({
  cookieGet: vi.fn(),
  verifyMock: vi.fn(),
  loadDraftMock: vi.fn(),
  submitMock: vi.fn(),
}));

vi.mock("next/headers", () => ({ cookies: async () => ({ get: cookieGet }) }));
vi.mock("@/lib/applicants/session-verification", () => ({ verifyApplicantSession: verifyMock }));
vi.mock("@/lib/applicants/review-service", () => ({
  loadReviewDraft: loadDraftMock,
  submitApplicantOnboarding: submitMock,
}));

const { submitReviewAction } = await import("@/app/onboarding/[resumeTokenId]/review/actions");

const TOKEN_ID = "88888888-8888-4888-8888-888888888888";
const INPUT = { informationCorrect: true, privacyNoticeAcknowledged: true, documentAuthenticityConfirmed: false };

beforeEach(() => {
  vi.resetAllMocks();
  cookieGet.mockReturnValue({ value: "raw-token" });
  verifyMock.mockResolvedValue({ valid: true, applicantId: "session-applicant" });
  // Even a draft claiming employmentNeedsAttention must not stop the action:
  // the database is the single authority.
  loadDraftMock.mockResolvedValue({ hasQualifyingDocument: false, employmentNeedsAttention: true });
});

describe("submitReviewAction (T6)", () => {
  test("submits for the session's applicant only, never a client-supplied id, and runs no employment preflight", async () => {
    submitMock.mockResolvedValue({ success: true, status: "submitted", submittedAt: null });
    const crafted = { ...INPUT, applicantId: "someone-else" } as never;
    const result = await submitReviewAction(TOKEN_ID, crafted);
    expect(result).toEqual({ success: true, status: "submitted", submittedAt: null });
    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(submitMock.mock.calls[0][0]).toBe("session-applicant");
    expect(JSON.stringify(submitMock.mock.calls[0][1])).not.toContain("someone-else");
  });

  test("passes the stable employment recovery code through", async () => {
    submitMock.mockResolvedValue({
      success: false,
      error: "Bitte prüfen und aktualisieren Sie zuerst Ihre Angaben zur Beschäftigung.",
      code: "employment_needs_attention",
    });
    expect(await submitReviewAction(TOKEN_ID, INPUT)).toEqual({
      success: false,
      error: "Bitte prüfen und aktualisieren Sie zuerst Ihre Angaben zur Beschäftigung.",
      code: "employment_needs_attention",
    });
  });

  test("passes the stable bank-details recovery code through (BANK-01)", async () => {
    submitMock.mockResolvedValue({
      success: false,
      error: "Bitte prüfen Sie zuerst Ihre Bank- und Steuerangaben: Kontoinhaber und eine gültige IBAN sind erforderlich.",
      code: "bank_details_need_attention",
    });
    expect(await submitReviewAction(TOKEN_ID, INPUT)).toEqual({
      success: false,
      error: "Bitte prüfen Sie zuerst Ihre Bank- und Steuerangaben: Kontoinhaber und eine gültige IBAN sind erforderlich.",
      code: "bank_details_need_attention",
    });
  });

  test("a generic failure carries no code", async () => {
    submitMock.mockResolvedValue({ success: false, error: "generic" });
    expect(await submitReviewAction(TOKEN_ID, INPUT)).toEqual({ success: false, error: "generic" });
  });

  test("an invalid session never reaches the service", async () => {
    verifyMock.mockResolvedValue({ valid: false });
    const result = await submitReviewAction(TOKEN_ID, INPUT);
    expect(result.success).toBe(false);
    expect(submitMock).not.toHaveBeenCalled();
  });
});
