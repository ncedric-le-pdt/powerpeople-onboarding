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
  FORM_OUTDATED_MESSAGE: "form-outdated-message",
  loadReviewDraft: loadDraftMock,
  submitApplicantOnboarding: submitMock,
}));

const { submitReviewAction } = await import("@/app/onboarding/[resumeTokenId]/review/actions");
const { CURRENT_FORM_CATALOG, ONBOARDING_FORM_VERSION } = await import("@/lib/onboarding/form-catalog");
const { catalogSha256 } = await import("@/lib/onboarding/form-catalog-hash");

// What the Review page hands the browser (computed on the server when it renders) and the
// browser sends back with "Absenden".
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
  // Even a draft claiming employmentNeedsAttention must not stop the action:
  // the database is the single authority.
  loadDraftMock.mockResolvedValue({ hasQualifyingDocument: false, employmentNeedsAttention: true });
});

describe("submitReviewAction (T6)", () => {
  test("submits for the session's applicant only, never a client-supplied id, and runs no employment preflight", async () => {
    submitMock.mockResolvedValue({ success: true, status: "submitted", submittedAt: null });
    const crafted = { ...INPUT, applicantId: "someone-else" } as never;
    const result = await submitReviewAction(TOKEN_ID, crafted, RENDERED);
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
    expect(await submitReviewAction(TOKEN_ID, INPUT, RENDERED)).toEqual({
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
    expect(await submitReviewAction(TOKEN_ID, INPUT, RENDERED)).toEqual({
      success: false,
      error: "Bitte prüfen Sie zuerst Ihre Bank- und Steuerangaben: Kontoinhaber und eine gültige IBAN sind erforderlich.",
      code: "bank_details_need_attention",
    });
  });

  test("a generic failure carries no code", async () => {
    submitMock.mockResolvedValue({ success: false, error: "generic" });
    expect(await submitReviewAction(TOKEN_ID, INPUT, RENDERED)).toEqual({ success: false, error: "generic" });
  });

  test("an invalid session never reaches the service", async () => {
    verifyMock.mockResolvedValue({ valid: false });
    const result = await submitReviewAction(TOKEN_ID, INPUT, RENDERED);
    expect(result.success).toBe(false);
    expect(submitMock).not.toHaveBeenCalled();
  });

  test("passes the server's own catalog and the verified session id to the service (EIN-01C)", async () => {
    submitMock.mockResolvedValue({ success: true, status: "submitted", submittedAt: null });
    await submitReviewAction(TOKEN_ID, INPUT, RENDERED);
    expect(submitMock.mock.calls[0][2]).toEqual({
      formVersion: ONBOARDING_FORM_VERSION,
      catalogSha256: catalogSha256(CURRENT_FORM_CATALOG),
      sessionResumeTokenId: TOKEN_ID,
      // Echoed to the database, which compares them with the stored bank information.
      reviewedBank: { accountSha256: "b".repeat(64), bankSha256: "c".repeat(64) },
    });
  });

  test("a page rendered for another catalog is refused before anything is written, and the applicant is told to reload", async () => {
    for (const rendered of [
      { ...RENDERED, catalogSha256: "0".repeat(64) },
      { ...RENDERED, formVersion: "2026-10-26-v1" },
    ]) {
      const result = await submitReviewAction(TOKEN_ID, INPUT, rendered);
      expect(result).toEqual({ success: false, error: "form-outdated-message", code: "form_outdated" });
    }
    expect(loadDraftMock).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
  });

  test.each([
    undefined,
    null,
    {},
    { formVersion: "", catalogSha256: RENDERED.catalogSha256 },
    { formVersion: RENDERED.formVersion, catalogSha256: "not-a-hash" },
    { formVersion: RENDERED.formVersion, catalogSha256: RENDERED.catalogSha256.toUpperCase() },
    { ...RENDERED, reviewedAccountSha256: undefined },
    { ...RENDERED, reviewedBankSha256: "short" },
    { ...RENDERED, reviewedAccountSha256: "B".repeat(64) },
  ])("malformed catalog evidence %j is a generic failure and never reaches the service", async (rendered) => {
    const result = await submitReviewAction(TOKEN_ID, INPUT, rendered as never);
    expect(result.success).toBe(false);
    expect(submitMock).not.toHaveBeenCalled();
  });

  test("an unauthenticated caller learns nothing about the catalog: the session is checked first", async () => {
    verifyMock.mockResolvedValue({ valid: false });
    const result = await submitReviewAction(TOKEN_ID, INPUT, { ...RENDERED, catalogSha256: "0".repeat(64) });
    expect(result.success).toBe(false);
    expect("code" in result ? result.code : undefined).toBeUndefined();
  });

  test("the browser-supplied catalog is only compared, never forwarded", async () => {
    submitMock.mockResolvedValue({ success: true, status: "submitted", submittedAt: null });
    await submitReviewAction(TOKEN_ID, INPUT, { ...RENDERED, extra: "ignored" } as never);
    expect(JSON.stringify(submitMock.mock.calls[0])).not.toContain("ignored");
  });
});
