import { beforeEach, describe, expect, test, vi } from "vitest";

// T6: submitApplicantOnboarding's mapping of the submit_applicant_onboarding
// RPC errors. Only the stable application-level result may reach the
// browser; never the SQLSTATE, hint, or database message.
vi.mock("server-only", () => ({}));

const { rpcMock, selectMock } = vi.hoisted(() => ({ rpcMock: vi.fn(), selectMock: vi.fn() }));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc: rpcMock,
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: selectMock }) }) }),
  }),
}));

vi.mock("@/lib/applicants/profile-service", () => ({}));
vi.mock("@/lib/applicants/document-service", () => ({}));

const {
  submitApplicantOnboarding,
  EMPLOYMENT_NEEDS_ATTENTION_MESSAGE,
  BANK_DETAILS_NEED_ATTENTION_MESSAGE,
} = await import("@/lib/applicants/review-service");

const PAYLOAD = {
  informationCorrect: true,
  privacyNoticeAcknowledged: true,
  documentAuthenticityConfirmed: false,
  privacyNoticeVersion: "v1",
};
const GENERIC = "Die Angaben konnten nicht gespeichert werden. Bitte versuchen Sie es erneut.";

beforeEach(() => {
  rpcMock.mockReset();
  selectMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("submitApplicantOnboarding — P0008 employment gate (T6)", () => {
  test.each(["employment_incomplete", "employment_revisit"])(
    "P0008 / %s -> one stable recovery code and a German message",
    async (hint) => {
      rpcMock.mockResolvedValue({
        data: null,
        error: { code: "P0008", hint, message: "internal: employment answers are incomplete" },
      });
      const result = await submitApplicantOnboarding("a", PAYLOAD);
      expect(result).toEqual({
        success: false,
        error: "Bitte prüfen und aktualisieren Sie zuerst Ihre Angaben zur Beschäftigung.",
        code: "employment_needs_attention",
      });
      expect(EMPLOYMENT_NEEDS_ATTENTION_MESSAGE).toBe(result.success ? "" : result.error);
      expect(JSON.stringify(result)).not.toMatch(/P0008|employment_incomplete|employment_revisit|internal/);
      expect(selectMock).not.toHaveBeenCalled();
    },
  );

  test("P0008 with an unknown hint is NOT treated as the recovery case", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0008", hint: "something_else", message: "x" } });
    expect(await submitApplicantOnboarding("a", PAYLOAD)).toEqual({ success: false, error: GENERIC });
  });

  test("P0004 / bank_details_invalid -> bank recovery code and a German actionable message (BANK-01)", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: "P0004", hint: "bank_details_invalid", message: "internal: bank details are invalid" },
    });
    const result = await submitApplicantOnboarding("a", PAYLOAD);
    expect(result).toEqual({
      success: false,
      error: BANK_DETAILS_NEED_ATTENTION_MESSAGE,
      code: "bank_details_need_attention",
    });
    expect(BANK_DETAILS_NEED_ATTENTION_MESSAGE).toMatch(/Bank- und Steuerangaben.*Kontoinhaber.*IBAN/);
    expect(JSON.stringify(result)).not.toMatch(/P0004|bank_details_invalid|internal/);
    expect(selectMock).not.toHaveBeenCalled();
  });

  test("bank_details_invalid under another error code is NOT the recovery case", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0008", hint: "bank_details_invalid", message: "x" } });
    expect(await submitApplicantOnboarding("a", PAYLOAD)).toEqual({ success: false, error: GENERIC });
  });

  test.each(["P0002", "P0003", "P0004", "P0006", "42501", undefined])(
    "%s keeps the generic error without a code",
    async (code) => {
      rpcMock.mockResolvedValue({ data: null, error: { code, hint: "year_changed", message: "db detail" } });
      const result = await submitApplicantOnboarding("a", PAYLOAD);
      expect(result).toEqual({ success: false, error: GENERIC });
      expect(JSON.stringify(result)).not.toMatch(/db detail/);
    },
  );

  test("success still reloads status and submitted_at", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });
    selectMock.mockResolvedValue({ data: { status: "submitted", submitted_at: "2026-10-06T10:00:00Z" }, error: null });
    expect(await submitApplicantOnboarding("a", PAYLOAD)).toEqual({
      success: true,
      status: "submitted",
      submittedAt: "2026-10-06T10:00:00Z",
    });
  });
});
