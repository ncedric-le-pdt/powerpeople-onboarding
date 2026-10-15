import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

// EIN-03: where the submit action gets network evidence from. Only the request headers, only when
// collection is switched on, and never from the browser's form values.
vi.mock("server-only", () => ({}));

const { cookieGet, headersGet, verifyMock, loadDraftMock, submitMock } = vi.hoisted(() => ({
  cookieGet: vi.fn(),
  headersGet: vi.fn(),
  verifyMock: vi.fn(),
  loadDraftMock: vi.fn(),
  submitMock: vi.fn(),
}));

const headersFactory = vi.hoisted(() => vi.fn());
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: cookieGet }),
  headers: headersFactory,
}));
vi.mock("@/lib/applicants/session-verification", () => ({ verifyApplicantSession: verifyMock }));
vi.mock("@/lib/applicants/review-service", () => ({
  FORM_OUTDATED_MESSAGE: "form-outdated-message",
  loadReviewDraft: loadDraftMock,
  submitApplicantOnboarding: submitMock,
}));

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
  submitMock.mockResolvedValue({ success: true, status: "submitted", submittedAt: null });
  headersFactory.mockResolvedValue({ get: headersGet });
  headersGet.mockImplementation((name: string) =>
    ({ "x-real-ip": "203.0.113.7", "x-forwarded-for": "198.51.100.9", "user-agent": "TestBrowser/1.0" })[name.toLowerCase()] ?? null,
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("submitReviewAction network evidence (EIN-03)", () => {
  test("collection off (default): the request headers are never read and nothing is passed", async () => {
    await submitReviewAction(TOKEN_ID, INPUT, RENDERED);
    expect(headersFactory).not.toHaveBeenCalled();
    expect(submitMock.mock.calls[0][2]).not.toHaveProperty("network");
  });

  test("collection on: address from X-Real-IP and the User-Agent from the headers, X-Forwarded-For ignored", async () => {
    vi.stubEnv("SUBMISSION_NETWORK_EVIDENCE_ENABLED", "true");
    await submitReviewAction(TOKEN_ID, INPUT, RENDERED);
    expect(submitMock.mock.calls[0][2].network).toEqual({ clientIp: "203.0.113.7", userAgent: "TestBrowser/1.0" });
  });

  test("a value supplied in the form input can never become evidence", async () => {
    vi.stubEnv("SUBMISSION_NETWORK_EVIDENCE_ENABLED", "true");
    headersGet.mockReturnValue(null);
    const crafted = { ...INPUT, clientIp: "192.0.2.99", userAgent: "forged", network: { clientIp: "192.0.2.98" } } as never;
    await submitReviewAction(TOKEN_ID, crafted, RENDERED);
    const evidence = submitMock.mock.calls[0][2];
    expect(JSON.stringify(evidence)).not.toContain("192.0.2.9");
    expect(JSON.stringify(evidence)).not.toContain("forged");
    expect(evidence.network).toEqual({ clientIp: null, userAgent: null });
  });

  test("an invalid session reads no headers", async () => {
    vi.stubEnv("SUBMISSION_NETWORK_EVIDENCE_ENABLED", "true");
    verifyMock.mockResolvedValue({ valid: false });
    await submitReviewAction(TOKEN_ID, INPUT, RENDERED);
    expect(headersFactory).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
  });
});
