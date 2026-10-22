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

// The application-side gate has its own tests (submission-guard.test.ts); here it never refuses.
const { guardMock } = vi.hoisted(() => ({ guardMock: vi.fn() }));
vi.mock("@/lib/applicants/submission-guard", () => ({ findApplicationGateRefusal: guardMock }));
vi.mock("@/lib/applicants/document-service", () => ({}));

const { ensureMock, callOrder } = vi.hoisted(() => ({ ensureMock: vi.fn(), callOrder: [] as string[] }));
vi.mock("@/lib/bank/ensure-identification", () => ({
  ensureBankIdentification: (...args: unknown[]) => {
    callOrder.push("ensureBankIdentification");
    return ensureMock(...args);
  },
}));

const {
  submitApplicantOnboarding,
  EMPLOYMENT_NEEDS_ATTENTION_MESSAGE,
  BANK_DETAILS_NEED_ATTENTION_MESSAGE,
  TAX_QUESTION_NEED_ATTENTION_MESSAGE,
  FORM_OUTDATED_MESSAGE,
  REVIEW_OUTDATED_MESSAGE,
} = await import("@/lib/applicants/review-service");

const EVIDENCE = {
  formVersion: "2026-10-26-v2",
  catalogSha256: "a".repeat(64),
  sessionResumeTokenId: "11111111-1111-4111-8111-111111111111",
  reviewedBank: { accountSha256: "b".repeat(64), bankSha256: "c".repeat(64) },
};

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
  ensureMock.mockReset();
  ensureMock.mockResolvedValue(undefined);
  guardMock.mockReset();
  guardMock.mockResolvedValue(null);
  callOrder.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("submitApplicantOnboarding — strict v2 RPC (EIN-01C)", () => {
  test("calls submit_applicant_onboarding_v2 with the declarations, the catalog evidence and the session id", async () => {
    rpcMock.mockImplementation(async (name: string) => {
      callOrder.push(name);
      return { data: null, error: null };
    });
    selectMock.mockResolvedValue({ data: { status: "submitted", submitted_at: "2026-10-06T10:00:00Z" }, error: null });
    await submitApplicantOnboarding("applicant-1", PAYLOAD, EVIDENCE);
    expect(rpcMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).toHaveBeenCalledWith("submit_applicant_onboarding_v2", {
      p_applicant_id: "applicant-1",
      p_information_correct: true,
      p_privacy_notice_acknowledged: true,
      p_document_authenticity_confirmed: false,
      p_privacy_notice_version: "v1",
      p_form_version: EVIDENCE.formVersion,
      p_catalog_sha256: EVIDENCE.catalogSha256,
      p_session_resume_token_id: EVIDENCE.sessionResumeTokenId,
      p_reviewed_account_sha256: EVIDENCE.reviewedBank.accountSha256,
      p_reviewed_bank_sha256: EVIDENCE.reviewedBank.bankSha256,
    });
    // Never the five-argument legacy entry point, and no IP / user agent / network data.
    expect(rpcMock.mock.calls.map((call) => call[0])).not.toContain("submit_applicant_onboarding");
    expect(Object.keys(rpcMock.mock.calls[0][1]).join(" ")).not.toMatch(/ip|agent|network/i);
  });

  test("derives a missing bank identification for that applicant BEFORE the snapshot is taken", async () => {
    rpcMock.mockImplementation(async (name: string) => {
      callOrder.push(name);
      return { data: null, error: null };
    });
    selectMock.mockResolvedValue({ data: { status: "submitted", submitted_at: null }, error: null });
    await submitApplicantOnboarding("applicant-1", PAYLOAD, EVIDENCE);
    expect(ensureMock).toHaveBeenCalledWith("applicant-1");
    expect(callOrder).toEqual(["ensureBankIdentification", "submit_applicant_onboarding_v2"]);
  });

  test.each(["catalog_mismatch", "privacy_version_mismatch"])(
    "P0004 / %s -> form_outdated: reload, nothing was submitted",
    async (hint) => {
      rpcMock.mockResolvedValue({ data: null, error: { code: "P0004", hint, message: "internal detail" } });
      const result = await submitApplicantOnboarding("a", PAYLOAD, EVIDENCE);
      expect(result).toEqual({ success: false, error: FORM_OUTDATED_MESSAGE, code: "form_outdated" });
      expect(JSON.stringify(result)).not.toMatch(/P0004|catalog_mismatch|internal/);
      expect(selectMock).not.toHaveBeenCalled();
    },
  );

  test("P0003 / review_outdated -> review_outdated: the bank information changed after the page was rendered, nothing was submitted", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0003", hint: "review_outdated", message: "internal detail" } });
    const result = await submitApplicantOnboarding("a", PAYLOAD, EVIDENCE);
    expect(result).toEqual({ success: false, error: REVIEW_OUTDATED_MESSAGE, code: "review_outdated" });
    expect(REVIEW_OUTDATED_MESSAGE).toMatch(/Bankangaben.*geändert/);
    expect(JSON.stringify(result)).not.toMatch(/P0003|internal/);
    expect(selectMock).not.toHaveBeenCalled();
  });

  test("review_outdated under another error code is NOT the reload case", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0004", hint: "review_outdated", message: "x" } });
    expect(await submitApplicantOnboarding("a", PAYLOAD, EVIDENCE)).toEqual({ success: false, error: GENERIC });
  });

  test.each([
    ["P0003", "session_changed"],
    ["P0004", "review_evidence_incomplete"],
    ["P0004", "evidence_required"],
    ["P0004", "form_version_unknown"],
    ["P0004", "legacy_binding_missing"],
    ["P0004", "snapshot_required_missing"],
    ["P0004", "declaration_unknown"],
  ])("%s / %s stays the generic error (a deployment or session defect, not an applicant action)", async (code, hint) => {
    rpcMock.mockResolvedValue({ data: null, error: { code, hint, message: "db detail" } });
    expect(await submitApplicantOnboarding("a", PAYLOAD, EVIDENCE)).toEqual({ success: false, error: GENERIC });
  });

  test("a failing bank derivation never stops the submission (the helper swallows its own errors)", async () => {
    ensureMock.mockResolvedValue(undefined);
    rpcMock.mockResolvedValue({ data: null, error: null });
    selectMock.mockResolvedValue({ data: { status: "submitted", submitted_at: null }, error: null });
    const result = await submitApplicantOnboarding("a", PAYLOAD, EVIDENCE);
    expect(result.success).toBe(true);
  });
});

describe("submitApplicantOnboarding — P0008 employment gate (T6)", () => {
  test.each(["employment_incomplete", "employment_revisit"])(
    "P0008 / %s -> one stable recovery code and a German message",
    async (hint) => {
      rpcMock.mockResolvedValue({
        data: null,
        error: { code: "P0008", hint, message: "internal: employment answers are incomplete" },
      });
      const result = await submitApplicantOnboarding("a", PAYLOAD, EVIDENCE);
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
    expect(await submitApplicantOnboarding("a", PAYLOAD, EVIDENCE)).toEqual({ success: false, error: GENERIC });
  });

  test("P0004 / bank_details_invalid -> bank recovery code and a German actionable message (BANK-01)", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: "P0004", hint: "bank_details_invalid", message: "internal: bank details are invalid" },
    });
    const result = await submitApplicantOnboarding("a", PAYLOAD, EVIDENCE);
    expect(result).toEqual({
      success: false,
      error: BANK_DETAILS_NEED_ATTENTION_MESSAGE,
      code: "bank_details_need_attention",
    });
    expect(BANK_DETAILS_NEED_ATTENTION_MESSAGE).toMatch(/Bank- und Steuerangaben.*Kontoinhaber.*IBAN/);
    expect(JSON.stringify(result)).not.toMatch(/P0004|bank_details_invalid|internal/);
    expect(selectMock).not.toHaveBeenCalled();
  });

  test("P0004 / tax_id_other_employer_missing -> tax question recovery code and a German actionable message", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: "P0004", hint: "tax_id_other_employer_missing", message: "internal: tax id question is unanswered" },
    });
    const result = await submitApplicantOnboarding("a", PAYLOAD, EVIDENCE);
    expect(result).toEqual({
      success: false,
      error: TAX_QUESTION_NEED_ATTENTION_MESSAGE,
      code: "tax_question_need_attention",
    });
    expect(TAX_QUESTION_NEED_ATTENTION_MESSAGE).toMatch(/Steuer-ID.*anderen Arbeitgeber/);
    expect(JSON.stringify(result)).not.toMatch(/P0004|tax_id_other_employer_missing|internal/);
    expect(selectMock).not.toHaveBeenCalled();
  });

  test("tax_id_other_employer_missing under another error code is NOT the recovery case", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0008", hint: "tax_id_other_employer_missing", message: "x" } });
    expect(await submitApplicantOnboarding("a", PAYLOAD, EVIDENCE)).toEqual({ success: false, error: GENERIC });
  });

  test("bank_details_invalid under another error code is NOT the recovery case", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0008", hint: "bank_details_invalid", message: "x" } });
    expect(await submitApplicantOnboarding("a", PAYLOAD, EVIDENCE)).toEqual({ success: false, error: GENERIC });
  });

  test.each(["P0002", "P0003", "P0004", "P0006", "42501", undefined])(
    "%s keeps the generic error without a code",
    async (code) => {
      rpcMock.mockResolvedValue({ data: null, error: { code, hint: "year_changed", message: "db detail" } });
      const result = await submitApplicantOnboarding("a", PAYLOAD, EVIDENCE);
      expect(result).toEqual({ success: false, error: GENERIC });
      expect(JSON.stringify(result)).not.toMatch(/db detail/);
    },
  );

  test("success still reloads status and submitted_at", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });
    selectMock.mockResolvedValue({ data: { status: "submitted", submitted_at: "2026-10-06T10:00:00Z" }, error: null });
    expect(await submitApplicantOnboarding("a", PAYLOAD, EVIDENCE)).toEqual({
      success: true,
      status: "submitted",
      submittedAt: "2026-10-06T10:00:00Z",
    });
  });
});

describe("submitApplicantOnboarding — application-side gates (independent of the database gate activation)", () => {
  test.each([
    ["tax_question", TAX_QUESTION_NEED_ATTENTION_MESSAGE, "tax_question_need_attention"],
    ["employment", EMPLOYMENT_NEEDS_ATTENTION_MESSAGE, "employment_needs_attention"],
  ])("a %s refusal stops the submission before anything is written or sent to the database", async (refusal, message, code) => {
    guardMock.mockResolvedValue(refusal);
    expect(await submitApplicantOnboarding("a", PAYLOAD, EVIDENCE)).toEqual({ success: false, error: message, code });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(ensureMock).not.toHaveBeenCalled();
  });

  test("'unavailable' (the guard could not read the stored answers) fails closed: generic retryable error, nothing is sent or logged with applicant data", async () => {
    guardMock.mockResolvedValue("unavailable");
    const result = await submitApplicantOnboarding("applicant-with-pii-id", PAYLOAD, EVIDENCE);
    expect(result).toEqual({ success: false, error: GENERIC });
    expect(result).not.toHaveProperty("code");
    expect(rpcMock).not.toHaveBeenCalled();
    expect(ensureMock).not.toHaveBeenCalled();
    expect(selectMock).not.toHaveBeenCalled();
    expect(JSON.stringify((console.error as unknown as { mock: { calls: unknown[] } }).mock.calls)).not.toContain("applicant-with-pii-id");
  });

  test("the database RPC is only reached when the guard answered null", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });
    selectMock.mockResolvedValue({ data: { status: "submitted", submitted_at: "2026-10-06T10:00:00Z" }, error: null });
    for (const refusal of ["tax_question", "employment", "unavailable"]) {
      guardMock.mockResolvedValue(refusal);
      expect((await submitApplicantOnboarding("a", PAYLOAD, EVIDENCE)).success).toBe(false);
    }
    expect(rpcMock).not.toHaveBeenCalled();
    guardMock.mockResolvedValue(null);
    expect((await submitApplicantOnboarding("a", PAYLOAD, EVIDENCE)).success).toBe(true);
    expect(rpcMock).toHaveBeenCalledTimes(1);
  });

  test("no refusal: the database RPC runs as before", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });
    selectMock.mockResolvedValue({ data: { status: "submitted", submitted_at: "2026-10-06T10:00:00Z" }, error: null });
    await submitApplicantOnboarding("a", PAYLOAD, EVIDENCE);
    expect(rpcMock).toHaveBeenCalledTimes(1);
  });
});
