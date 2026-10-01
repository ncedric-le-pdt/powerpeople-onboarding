import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockVerifyOfficeSession, mockRecordCorrection, mockProcessCandidate, mockSendInvitation, mockGetDetail } = vi.hoisted(() => ({
  mockVerifyOfficeSession: vi.fn(),
  mockRecordCorrection: vi.fn(),
  mockProcessCandidate: vi.fn(),
  mockSendInvitation: vi.fn(),
  mockGetDetail: vi.fn(),
}));

vi.mock("@/lib/office/session", () => ({
  verifyOfficeSession: mockVerifyOfficeSession,
}));
vi.mock("@/lib/office/invitations-service", () => ({
  recordInboundEmailCorrection: mockRecordCorrection,
}));
vi.mock("@/lib/zvoove/inbound/processing-service", () => ({
  processZvooveInboundCandidate: mockProcessCandidate,
}));
vi.mock("@/lib/zvoove/invitation/targeted-processing-service", () => ({
  processInvitationForApplicant: mockSendInvitation,
}));
vi.mock("@/lib/office/applicant-detail-service", () => ({
  getOfficeApplicantDetail: mockGetDetail,
}));

import { correctInboundEmailAction, sendInvitationAction } from "@/app/office/(dashboard)/invitations/actions";

const CANDIDATE_ID = "aaaaaaaa-1111-1111-1111-111111111111";
const SESSION = { valid: true, userId: "office-user-1", email: "office@example.invalid", fullName: "Office", branch: "Mannheim" };

beforeEach(() => {
  mockVerifyOfficeSession.mockReset();
  mockRecordCorrection.mockReset();
  mockProcessCandidate.mockReset();
  mockSendInvitation.mockReset();
  mockGetDetail.mockReset();
});

describe("correctInboundEmailAction (Ticket P1-C)", () => {
  test("Office authorization: an invalid session is rejected without writing or processing anything", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ valid: false });

    const result = await correctInboundEmailAction(CANDIDATE_ID, "person@example.invalid");

    expect(result).toEqual({ success: false, error: "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an." });
    expect(mockRecordCorrection).not.toHaveBeenCalled();
    expect(mockProcessCandidate).not.toHaveBeenCalled();
  });

  test.each(["", "   ", "no-at-sign", "a@", "@example.invalid", `${"x".repeat(250)}@example.invalid`])(
    "rejects invalid email %j without writing anything",
    async (email) => {
      mockVerifyOfficeSession.mockResolvedValue(SESSION);

      const result = await correctInboundEmailAction(CANDIDATE_ID, email);

      expect(result).toEqual({ success: false, error: "Bitte geben Sie eine gültige E-Mail-Adresse ein." });
      expect(mockRecordCorrection).not.toHaveBeenCalled();
    },
  );

  test("rejects a malformed candidate id without writing anything", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);

    const result = await correctInboundEmailAction("not-a-uuid", "person@example.invalid");

    expect(result.success).toBe(false);
    expect(mockRecordCorrection).not.toHaveBeenCalled();
  });

  test("normalizes the email and records it with the session's own user and branch, then reuses the existing import pipeline", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ ...SESSION, branch: "Hannover" });
    mockRecordCorrection.mockResolvedValue("recorded");
    mockProcessCandidate.mockResolvedValue({ outcome: "imported", applicantId: "applicant-1" });
    mockSendInvitation.mockResolvedValue({ outcome: "sent" });

    const result = await correctInboundEmailAction(CANDIDATE_ID, "  Person@Example.INVALID ");

    expect(mockRecordCorrection).toHaveBeenCalledWith(CANDIDATE_ID, "person@example.invalid", "office-user-1", "Hannover");
    expect(mockProcessCandidate).toHaveBeenCalledWith(CANDIDATE_ID, "candidate_id");
    // The invitation for the newly imported applicant is sent once through
    // the existing targeted invitation service (the periodic pass may be paused).
    expect(mockSendInvitation).toHaveBeenCalledTimes(1);
    expect(mockSendInvitation).toHaveBeenCalledWith("applicant-1");
    expect(result).toEqual({ success: true, message: expect.stringContaining("Die Einladung wurde versendet.") });
  });

  test("a correction whose import does not complete never triggers an invitation", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockRecordCorrection.mockResolvedValue("recorded");
    for (const outcome of ["identity_conflict", "email_missing", "not_claimable", "processing_failed"]) {
      mockProcessCandidate.mockResolvedValueOnce({ outcome });
      await correctInboundEmailAction(CANDIDATE_ID, "person@example.invalid");
    }
    expect(mockSendInvitation).not.toHaveBeenCalled();
  });

  test("an imported correction whose invitation send fails reports that honestly", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockRecordCorrection.mockResolvedValue("recorded");
    mockProcessCandidate.mockResolvedValue({ outcome: "imported", applicantId: "applicant-1" });
    mockSendInvitation.mockResolvedValue({ outcome: "failed", errorCode: "provider_error" });

    const result = await correctInboundEmailAction(CANDIDATE_ID, "person@example.invalid");

    expect(result).toEqual({ success: true, message: expect.stringContaining("Versand der Einladung ist fehlgeschlagen") });
  });

  test("duplicate protection: an address already in use is refused and nothing is processed", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockRecordCorrection.mockResolvedValue("email_in_use");

    const result = await correctInboundEmailAction(CANDIDATE_ID, "taken@example.invalid");

    expect(result).toEqual({ success: false, error: expect.stringContaining("bereits einer anderen Bewerbung zugeordnet") });
    expect(mockProcessCandidate).not.toHaveBeenCalled();
  });

  test.each([
    ["not_correctable", "Status hat sich inzwischen geändert"],
    ["not_found", "konnte nicht gespeichert werden"],
  ])("%s is refused and nothing is processed", async (outcome, message) => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockRecordCorrection.mockResolvedValue(outcome);

    const result = await correctInboundEmailAction(CANDIDATE_ID, "person@example.invalid");

    expect(result).toEqual({ success: false, error: expect.stringContaining(message) });
    expect(mockProcessCandidate).not.toHaveBeenCalled();
  });

  test("an infrastructure failure while recording returns a generic error", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockRecordCorrection.mockRejectedValue(new Error("db down"));

    const result = await correctInboundEmailAction(CANDIDATE_ID, "person@example.invalid");

    expect(result).toEqual({ success: false, error: expect.stringContaining("konnte nicht gespeichert werden") });
    expect(mockProcessCandidate).not.toHaveBeenCalled();
  });

  test.each([
    ["identity_conflict", "nichts zusammengeführt"],
    ["not_claimable", "gerade verarbeitet"],
    ["email_missing", "später erneut speichern"],
    ["processing_failed", "noch nicht abgeschlossen"],
  ])("a recorded correction whose import ends in %s reports that honestly", async (outcome, message) => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockRecordCorrection.mockResolvedValue("recorded");
    mockProcessCandidate.mockResolvedValue({ outcome });

    const result = await correctInboundEmailAction(CANDIDATE_ID, "person@example.invalid");

    expect(result).toEqual({ success: true, message: expect.stringContaining(message) });
  });

  test("an unexpected processing exception still reports the saved correction and never logs the email", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockRecordCorrection.mockResolvedValue("recorded");
    mockProcessCandidate.mockRejectedValue(new TypeError("person@example.invalid exploded"));

    const result = await correctInboundEmailAction(CANDIDATE_ID, "person@example.invalid");

    expect(result.success).toBe(true);
    expect(JSON.stringify(consoleErrorSpy.mock.calls)).not.toContain("person@example.invalid");
    consoleErrorSpy.mockRestore();
  });
});

describe("sendInvitationAction", () => {
  const APPLICANT_ID = "bbbbbbbb-2222-2222-2222-222222222222";

  test("Office authorization: an invalid session sends nothing", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ valid: false });

    const result = await sendInvitationAction(APPLICANT_ID);

    expect(result.success).toBe(false);
    expect(mockGetDetail).not.toHaveBeenCalled();
    expect(mockSendInvitation).not.toHaveBeenCalled();
  });

  test("an invalid applicant id is rejected without any lookup or send", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);

    const result = await sendInvitationAction("not-a-uuid");

    expect(result.success).toBe(false);
    expect(mockGetDetail).not.toHaveBeenCalled();
    expect(mockSendInvitation).not.toHaveBeenCalled();
  });

  test("cross-branch: another branch's (or an unknown) applicant is rejected and nothing is sent", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ ...SESSION, branch: "Hannover" });
    mockGetDetail.mockResolvedValue({ status: "not_found" });

    const result = await sendInvitationAction(APPLICANT_ID);

    expect(mockGetDetail).toHaveBeenCalledWith(APPLICANT_ID, "Hannover");
    expect(result.success).toBe(false);
    expect(mockSendInvitation).not.toHaveBeenCalled();
  });

  test.each([
    ["sent", true, "Die Einladung wurde versendet."],
    ["already_sent", true, "bereits versendet"],
    ["failed", false, "fehlgeschlagen"],
    ["not_claimable", false, "in einigen Minuten erneut"],
    ["not_configured", false, "nicht eingerichtet"],
    ["not_eligible", false, "keine Einladung"],
  ])("own-branch applicant: outcome %s is reported (success=%s)", async (outcome, success, text) => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockGetDetail.mockResolvedValue({ status: "found", detail: {} });
    mockSendInvitation.mockResolvedValue({ outcome });

    const result = await sendInvitationAction(APPLICANT_ID);

    expect(mockSendInvitation).toHaveBeenCalledTimes(1);
    expect(mockSendInvitation).toHaveBeenCalledWith(APPLICANT_ID);
    expect(result.success).toBe(success);
    expect(JSON.stringify(result)).toContain(text);
  });
});
