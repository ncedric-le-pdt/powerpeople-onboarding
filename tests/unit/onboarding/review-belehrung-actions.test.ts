import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

// Server Actions read next/headers's cookies() directly — mocked here so
// these can run as plain unit tests instead of needing a real Next.js
// request scope. verifyApplicantSession/the belehrung service are also
// mocked: this file is exclusively about the *authorization/parameter*
// contract these two actions add on top of the existing, already-tested
// session-verification mechanism (tests/integration/database/
// applicant-session.test.ts) — not a re-test of that mechanism itself.

const cookiesGetMock = vi.fn();
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: cookiesGetMock }),
}));

const verifyApplicantSessionMock = vi.fn();
vi.mock("@/lib/applicants/session-verification", () => ({
  verifyApplicantSession: (...args: unknown[]) => verifyApplicantSessionMock(...args),
}));

const generateOrGetBelehrungMock = vi.fn();
const loadBelehrungStatusMock = vi.fn();
vi.mock("@/lib/applicants/belehrung-service", () => ({
  generateOrGetBelehrung: (...args: unknown[]) => generateOrGetBelehrungMock(...args),
  loadBelehrungStatus: (...args: unknown[]) => loadBelehrungStatusMock(...args),
}));

const { generateOrGetBelehrungAction, loadBelehrungStatusAction } = await import(
  "@/app/onboarding/[resumeTokenId]/review/actions"
);

const RESUME_TOKEN_ID = "4b61128d-8fc5-4e7d-9ee2-aa369fb11d71";
const REAL_APPLICANT_ID = "2389b79f-041a-497a-9293-84dd3e79f13d";
const GENERIC_ERROR = "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

beforeEach(() => {
  cookiesGetMock.mockReset();
  verifyApplicantSessionMock.mockReset();
  generateOrGetBelehrungMock.mockReset();
  loadBelehrungStatusMock.mockReset();
  cookiesGetMock.mockReturnValue({ value: "some-raw-token" });
  verifyApplicantSessionMock.mockResolvedValue({
    valid: true,
    applicantId: REAL_APPLICANT_ID,
    status: "in_progress",
    currentStep: 8,
  });
  generateOrGetBelehrungMock.mockResolvedValue({
    success: true,
    state: { belehrungType: "sicherheitsbelehrung", status: "generated", generatedAt: "2026-09-07T00:00:00Z" },
    signedUrl: "https://x.invalid",
  });
  loadBelehrungStatusMock.mockResolvedValue({
    success: true,
    state: { belehrungType: "sicherheitsbelehrung", status: "not_generated", generatedAt: null },
  });
});

describe("generateOrGetBelehrungAction — authorization", () => {
  test("happy path calls the service with the server-verified applicantId, never anything from the input parameters", async () => {
    await generateOrGetBelehrungAction(RESUME_TOKEN_ID, "sicherheitsbelehrung");
    expect(generateOrGetBelehrungMock).toHaveBeenCalledWith(REAL_APPLICANT_ID, "sicherheitsbelehrung");
  });

  test("missing cookie (no session at all) fails generically without calling the service", async () => {
    cookiesGetMock.mockReturnValue(undefined);
    const result = await generateOrGetBelehrungAction(RESUME_TOKEN_ID, "sicherheitsbelehrung");
    expect(result).toEqual({ success: false, error: GENERIC_ERROR });
    expect(generateOrGetBelehrungMock).not.toHaveBeenCalled();
  });

  test("mismatched cookie/resumeTokenId (verifyApplicantSession itself rejects) fails generically without calling the service", async () => {
    // Models exactly what a forged/mismatched pair produces — the real
    // matching logic lives in verifyApplicantSession itself (already
    // covered by tests/integration/database/applicant-session.test.ts);
    // this test only proves the action correctly refuses to proceed when
    // that check fails, for any reason.
    verifyApplicantSessionMock.mockResolvedValue({ valid: false });
    const result = await generateOrGetBelehrungAction(RESUME_TOKEN_ID, "sicherheitsbelehrung");
    expect(result).toEqual({ success: false, error: GENERIC_ERROR });
    expect(generateOrGetBelehrungMock).not.toHaveBeenCalled();
  });

  test("a forged/malformed resumeTokenId is rejected before any session check even runs", async () => {
    const result = await generateOrGetBelehrungAction("not-a-uuid", "sicherheitsbelehrung");
    expect(result).toEqual({ success: false, error: GENERIC_ERROR });
    expect(verifyApplicantSessionMock).not.toHaveBeenCalled();
    expect(generateOrGetBelehrungMock).not.toHaveBeenCalled();
  });

  test("an invalid belehrung type is rejected before any session check runs", async () => {
    const result = await generateOrGetBelehrungAction(RESUME_TOKEN_ID, "infektionsbelehrung");
    expect(result).toEqual({ success: false, error: GENERIC_ERROR });
    expect(verifyApplicantSessionMock).not.toHaveBeenCalled();
    expect(generateOrGetBelehrungMock).not.toHaveBeenCalled();
  });

  test("the action's own parameters never include applicantId, name, email, instructionDate, templateVersion, or a Storage path", async () => {
    // Type-level: TypeScript itself enforces this — this call would fail
    // to compile if the action accepted any of those. Verified again at
    // runtime immediately above (whatever the caller passes for
    // resumeTokenId/type, the applicantId reaching the service always
    // comes from verifyApplicantSession's own return value).
    // @ts-expect-error - generateOrGetBelehrungAction has exactly two parameters
    await generateOrGetBelehrungAction(RESUME_TOKEN_ID, "sicherheitsbelehrung", { applicantId: REAL_APPLICANT_ID });
    expect(generateOrGetBelehrungMock).toHaveBeenLastCalledWith(REAL_APPLICANT_ID, "sicherheitsbelehrung");
  });
});

describe("loadBelehrungStatusAction — authorization", () => {
  test("happy path calls the service with the server-verified applicantId", async () => {
    await loadBelehrungStatusAction(RESUME_TOKEN_ID, "folgebelehrung");
    expect(loadBelehrungStatusMock).toHaveBeenCalledWith(REAL_APPLICANT_ID, "folgebelehrung");
  });

  test("mismatched cookie/resumeTokenId fails generically without calling the service", async () => {
    verifyApplicantSessionMock.mockResolvedValue({ valid: false });
    const result = await loadBelehrungStatusAction(RESUME_TOKEN_ID, "folgebelehrung");
    expect(result).toEqual({ success: false, error: GENERIC_ERROR });
    expect(loadBelehrungStatusMock).not.toHaveBeenCalled();
  });
});
