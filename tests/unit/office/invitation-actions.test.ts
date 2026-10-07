import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const {
  mockVerifyOfficeSession,
  mockRecordCorrection,
  mockProcessCandidate,
  mockSendInvitation,
  mockGetDetail,
  mockRecordApplicantCorrection,
  mockRequestResend,
  mockSendReminder,
  mockReleaseCandidate,
  mockDismissCandidate,
  mockSuppressOnboarding,
} = vi.hoisted(() => ({
  mockReleaseCandidate: vi.fn(),
  mockDismissCandidate: vi.fn(),
  mockSuppressOnboarding: vi.fn(),
  mockSendReminder: vi.fn(),
  mockRecordApplicantCorrection: vi.fn(),
  mockRequestResend: vi.fn(),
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
  recordApplicantEmailCorrection: mockRecordApplicantCorrection,
  requestInvitationResend: mockRequestResend,
  releaseInboundCandidate: mockReleaseCandidate,
  dismissInboundCandidate: mockDismissCandidate,
  suppressApplicantOnboarding: mockSuppressOnboarding,
}));
vi.mock("@/lib/zvoove/inbound/processing-service", () => ({
  processZvooveInboundCandidate: mockProcessCandidate,
}));
vi.mock("@/lib/zvoove/invitation/targeted-processing-service", () => ({
  processInvitationForApplicant: mockSendInvitation,
}));
vi.mock("@/lib/office/invitation-reminder-service", () => ({
  sendInvitationReminder: mockSendReminder,
}));
vi.mock("@/lib/office/applicant-detail-service", () => ({
  getOfficeApplicantDetail: mockGetDetail,
}));

import {
  correctApplicantEmailAction,
  correctInboundEmailAction,
  dismissCandidateAction,
  markOnboardingNotRequiredAction,
  releaseCandidateAction,
  resendInvitationAction,
  sendInvitationAction,
  sendInvitationReminderAction,
} from "@/app/office/(dashboard)/invitations/actions";

const CANDIDATE_ID = "aaaaaaaa-1111-1111-1111-111111111111";
const SESSION = { valid: true, userId: "office-user-1", email: "office@example.invalid", fullName: "Office", branch: "Mannheim" };

beforeEach(() => {
  mockVerifyOfficeSession.mockReset();
  mockRecordCorrection.mockReset();
  mockProcessCandidate.mockReset();
  mockSendInvitation.mockReset();
  mockGetDetail.mockReset();
  mockRecordApplicantCorrection.mockReset();
  mockRequestResend.mockReset();
  mockSendReminder.mockReset();
  mockReleaseCandidate.mockReset();
  mockDismissCandidate.mockReset();
  mockSuppressOnboarding.mockReset();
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

describe("correctApplicantEmailAction", () => {
  test("Office authorization: an invalid session changes nothing", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ valid: false });
    const result = await correctApplicantEmailAction(CANDIDATE_ID, "new@example.invalid");
    expect(result.success).toBe(false);
    expect(mockRecordApplicantCorrection).not.toHaveBeenCalled();
  });

  test.each(["", "no-at-sign", "a@"])("invalid email %j is rejected before any write", async (email) => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    const result = await correctApplicantEmailAction(CANDIDATE_ID, email);
    expect(result).toEqual({ success: false, error: "Bitte geben Sie eine gültige E-Mail-Adresse ein." });
    expect(mockRecordApplicantCorrection).not.toHaveBeenCalled();
  });

  test("a malformed candidate id is rejected before any write", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    expect((await correctApplicantEmailAction("x", "new@example.invalid")).success).toBe(false);
    expect(mockRecordApplicantCorrection).not.toHaveBeenCalled();
  });

  test("normalizes and records with the session's own user/branch, and never sends an invitation", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ ...SESSION, branch: "Hannover" });
    mockRecordApplicantCorrection.mockResolvedValue({ outcome: "recorded", invitationWasSent: false });

    const result = await correctApplicantEmailAction(CANDIDATE_ID, "  New@Example.INVALID ");

    expect(mockRecordApplicantCorrection).toHaveBeenCalledWith(CANDIDATE_ID, "new@example.invalid", "office-user-1", "Hannover");
    expect(result).toEqual({
      success: true,
      email: "new@example.invalid",
      resendAvailable: false,
      message: expect.stringContaining("keine Einladung versendet"),
    });
    expect(mockSendInvitation).not.toHaveBeenCalled();
    expect(mockRequestResend).not.toHaveBeenCalled();
  });

  test("after an already-sent invitation: no resend, but the explicit resend is offered", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockRecordApplicantCorrection.mockResolvedValue({ outcome: "recorded", invitationWasSent: true });

    const result = await correctApplicantEmailAction(CANDIDATE_ID, "new@example.invalid");

    expect(result).toMatchObject({ success: true, resendAvailable: true, message: expect.stringContaining("Link ist jetzt ungültig") });
    expect(mockSendInvitation).not.toHaveBeenCalled();
  });

  test("the same email is reported as unchanged", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockRecordApplicantCorrection.mockResolvedValue({ outcome: "unchanged", invitationWasSent: false });
    expect(await correctApplicantEmailAction(CANDIDATE_ID, "same@example.invalid")).toMatchObject({
      success: true,
      resendAvailable: false,
      message: expect.stringContaining("nichts geändert"),
    });
  });

  test.each([
    ["email_in_use", "bereits einer anderen Bewerbung zugeordnet"],
    ["onboarding_started", "Onboarding wurde bereits"],
    ["invitation_in_flight", "gerade versendet"],
    ["not_correctable", "nicht geändert werden"],
    ["not_found", "nicht geändert werden"],
  ])("%s is refused with a clear message", async (outcome, text) => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockRecordApplicantCorrection.mockResolvedValue({ outcome, invitationWasSent: false });
    const result = await correctApplicantEmailAction(CANDIDATE_ID, "new@example.invalid");
    expect(result).toEqual({ success: false, error: expect.stringContaining(text) });
    expect(mockSendInvitation).not.toHaveBeenCalled();
  });

  test("never logs the email on failure", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockRecordApplicantCorrection.mockRejectedValue(new Error("secret@example.invalid boom"));
    const result = await correctApplicantEmailAction(CANDIDATE_ID, "secret@example.invalid");
    expect(result.success).toBe(false);
    expect(JSON.stringify(consoleErrorSpy.mock.calls)).not.toContain("secret@example.invalid");
  });
});

describe("resendInvitationAction", () => {
  test("Office authorization: an invalid session sends nothing", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ valid: false });
    expect((await resendInvitationAction(CANDIDATE_ID)).success).toBe(false);
    expect(mockRequestResend).not.toHaveBeenCalled();
    expect(mockSendInvitation).not.toHaveBeenCalled();
  });

  test("not available (conditions not met / other branch / unknown) sends nothing", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ ...SESSION, branch: "Hannover" });
    mockRequestResend.mockResolvedValue(null);
    expect((await resendInvitationAction(CANDIDATE_ID)).success).toBe(false);
    expect(mockRequestResend).toHaveBeenCalledWith(CANDIDATE_ID, "office-user-1", "Hannover");
    expect(mockSendInvitation).not.toHaveBeenCalled();
  });

  test("available: prepares once and sends exactly one invitation through the existing service", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockRequestResend.mockResolvedValue("applicant-9");
    mockSendInvitation.mockResolvedValue({ outcome: "sent" });

    expect(await resendInvitationAction(CANDIDATE_ID)).toEqual({ success: true, message: "Die Einladung wurde versendet." });
    expect(mockSendInvitation).toHaveBeenCalledTimes(1);
    expect(mockSendInvitation).toHaveBeenCalledWith("applicant-9");
  });

  test("a failed send after preparing is reported", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockRequestResend.mockResolvedValue("applicant-9");
    mockSendInvitation.mockResolvedValue({ outcome: "failed" });
    expect(await resendInvitationAction(CANDIDATE_ID)).toEqual({ success: false, error: expect.stringContaining("fehlgeschlagen") });
  });
});

describe("sendInvitationReminderAction", () => {
  test("an invalid session is rejected before anything is claimed or sent", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ valid: false });

    const result = await sendInvitationReminderAction(CANDIDATE_ID);

    expect(result).toEqual({ success: false, error: "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an." });
    expect(mockSendReminder).not.toHaveBeenCalled();
  });

  test("a malformed id never reaches the service", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);

    const result = await sendInvitationReminderAction("not-a-uuid");

    expect(result.success).toBe(false);
    expect(mockSendReminder).not.toHaveBeenCalled();
  });

  test("user and branch come only from the verified session", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockSendReminder.mockResolvedValue("sent");

    const result = await sendInvitationReminderAction(CANDIDATE_ID);

    expect(mockSendReminder).toHaveBeenCalledWith(CANDIDATE_ID, "office-user-1", "Mannheim");
    expect(result).toEqual({ success: true, message: "Die Erinnerung wurde versendet." });
  });

  test("a completed applicant gets a clear rejection, not a success", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockSendReminder.mockResolvedValue("onboarding_completed");

    const result = await sendInvitationReminderAction(CANDIDATE_ID);

    expect(result).toEqual({
      success: false,
      error: "Das Onboarding wurde bereits abgeschlossen – es wird keine Erinnerung gesendet.",
    });
  });

  test.each(["send_failed", "error", "duplicate", "not_found", "invitation_not_sent", "email_corrected_resend_needed", "invalid_email", "not_eligible"])(
    "%s is shown as an error with a useful German message",
    async (outcome) => {
      mockVerifyOfficeSession.mockResolvedValue(SESSION);
      mockSendReminder.mockResolvedValue(outcome);

      const result = await sendInvitationReminderAction(CANDIDATE_ID);

      expect(result.success).toBe(false);
      expect((result as { error: string }).error.length).toBeGreaterThan(20);
    },
  );

  test("a send failure message says nothing was recorded", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockSendReminder.mockResolvedValue("send_failed");

    const result = await sendInvitationReminderAction(CANDIDATE_ID);

    expect((result as { error: string }).error).toContain("nichts im Kommunikationsverlauf vermerkt");
  });

  test("an unexpected throw becomes a generic error", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockSendReminder.mockRejectedValue(new Error("boom"));

    const result = await sendInvitationReminderAction(CANDIDATE_ID);

    expect(result.success).toBe(false);
  });
});

describe("releaseCandidateAction (staged candidates)", () => {
  test("Office authorization: an invalid session releases, processes and sends nothing", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ valid: false });

    const result = await releaseCandidateAction(CANDIDATE_ID);

    expect(result).toEqual({ success: false, error: "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an." });
    expect(mockReleaseCandidate).not.toHaveBeenCalled();
    expect(mockProcessCandidate).not.toHaveBeenCalled();
    expect(mockSendInvitation).not.toHaveBeenCalled();
  });

  test("a malformed candidate id never reaches the service", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);

    expect((await releaseCandidateAction("not-a-uuid")).success).toBe(false);
    expect(mockReleaseCandidate).not.toHaveBeenCalled();
  });

  test("user and branch come only from the verified session; a real release runs the normal import then sends exactly one invitation", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ ...SESSION, branch: "Hannover" });
    mockReleaseCandidate.mockResolvedValue("released");
    mockProcessCandidate.mockResolvedValue({ outcome: "imported", applicantId: "applicant-1" });
    mockSendInvitation.mockResolvedValue({ outcome: "sent" });

    const result = await releaseCandidateAction(CANDIDATE_ID);

    expect(mockReleaseCandidate).toHaveBeenCalledWith(CANDIDATE_ID, "office-user-1", "Hannover");
    expect(mockProcessCandidate).toHaveBeenCalledWith(CANDIDATE_ID, "candidate_id");
    expect(mockSendInvitation).toHaveBeenCalledTimes(1);
    expect(mockSendInvitation).toHaveBeenCalledWith("applicant-1");
    expect(result.success).toBe(true);
    expect(result.success && result.message).toContain("Die Einladung wurde versendet.");
  });

  test("IDEMPOTENT: a repeated release succeeds but processes and sends nothing", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockReleaseCandidate.mockResolvedValue("already_released");

    const result = await releaseCandidateAction(CANDIDATE_ID);

    expect(result).toEqual({ success: true, message: "Der Kandidat wurde bereits freigegeben." });
    expect(mockProcessCandidate).not.toHaveBeenCalled();
    expect(mockSendInvitation).not.toHaveBeenCalled();
  });

  test.each(["dismissed", "not_releasable", "not_found"] as const)(
    "outcome %s is an error and processes nothing",
    async (outcome) => {
      mockVerifyOfficeSession.mockResolvedValue(SESSION);
      mockReleaseCandidate.mockResolvedValue(outcome);

      const result = await releaseCandidateAction(CANDIDATE_ID);

      expect(result.success).toBe(false);
      expect(mockProcessCandidate).not.toHaveBeenCalled();
      expect(mockSendInvitation).not.toHaveBeenCalled();
    },
  );

  test("an infrastructure failure releasing returns a generic error and processes nothing", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockReleaseCandidate.mockRejectedValue(new Error("db down"));

    const result = await releaseCandidateAction(CANDIDATE_ID);

    expect(result).toEqual({ success: false, error: "Die Aktion konnte nicht ausgeführt werden. Bitte versuchen Sie es erneut." });
    expect(mockProcessCandidate).not.toHaveBeenCalled();
  });

  test.each([
    ["identity_conflict", "bereits einer anderen Bewerbung zugeordnet"],
    ["email_missing", "keine gültige E-Mail-Adresse"],
    ["office_unmapped", "Import konnte noch nicht abgeschlossen"],
    ["claim_lost", "wird gerade verarbeitet"],
  ])("a released candidate whose import ends %s reports it and never sends an invitation", async (outcome, fragment) => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockReleaseCandidate.mockResolvedValue("released");
    mockProcessCandidate.mockResolvedValue({ outcome });

    const result = await releaseCandidateAction(CANDIDATE_ID);

    expect(result.success).toBe(true);
    expect(result.success && result.message).toContain(fragment);
    expect(mockSendInvitation).not.toHaveBeenCalled();
  });

  test("an unexpected processing exception still reports the release and never logs identifiers", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockReleaseCandidate.mockResolvedValue("released");
    mockProcessCandidate.mockRejectedValue(new TypeError("boom: person@example.invalid"));
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const result = await releaseCandidateAction(CANDIDATE_ID);

    expect(result.success).toBe(true);
    expect(mockSendInvitation).not.toHaveBeenCalled();
    expect(JSON.stringify(consoleSpy.mock.calls)).not.toContain("person@example.invalid");
    consoleSpy.mockRestore();
  });

  test("an imported candidate whose invitation send fails reports that honestly", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockReleaseCandidate.mockResolvedValue("released");
    mockProcessCandidate.mockResolvedValue({ outcome: "imported", applicantId: "applicant-1" });
    mockSendInvitation.mockResolvedValue({ outcome: "failed", errorCode: "x" });

    const result = await releaseCandidateAction(CANDIDATE_ID);

    expect(result.success && result.message).toContain("Der Versand der Einladung ist fehlgeschlagen");
  });
});

describe("dismissCandidateAction (staged candidates)", () => {
  test("Office authorization: an invalid session dismisses nothing", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ valid: false });

    expect((await dismissCandidateAction(CANDIDATE_ID)).success).toBe(false);
    expect(mockDismissCandidate).not.toHaveBeenCalled();
  });

  test("a malformed candidate id never reaches the service", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);

    expect((await dismissCandidateAction("x")).success).toBe(false);
    expect(mockDismissCandidate).not.toHaveBeenCalled();
  });

  test.each(["dismissed", "already_dismissed"] as const)("outcome %s succeeds and never imports or invites", async (outcome) => {
    mockVerifyOfficeSession.mockResolvedValue({ ...SESSION, branch: "Berlin" });
    mockDismissCandidate.mockResolvedValue(outcome);

    const result = await dismissCandidateAction(CANDIDATE_ID);

    expect(mockDismissCandidate).toHaveBeenCalledWith(CANDIDATE_ID, "office-user-1", "Berlin");
    expect(result.success).toBe(true);
    expect(mockProcessCandidate).not.toHaveBeenCalled();
    expect(mockSendInvitation).not.toHaveBeenCalled();
  });

  test.each(["not_dismissible", "not_found"] as const)("outcome %s is an error", async (outcome) => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockDismissCandidate.mockResolvedValue(outcome);

    expect((await dismissCandidateAction(CANDIDATE_ID)).success).toBe(false);
  });

  test("an infrastructure failure returns a generic error", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockDismissCandidate.mockRejectedValue(new Error("db down"));

    expect(await dismissCandidateAction(CANDIDATE_ID)).toEqual({
      success: false,
      error: "Die Aktion konnte nicht ausgeführt werden. Bitte versuchen Sie es erneut.",
    });
  });
});

describe("markOnboardingNotRequiredAction (imported applicants)", () => {
  const APPLICANT_ID = "bbbbbbbb-2222-2222-2222-222222222222";

  test("Office authorization: an invalid session suppresses nothing", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ valid: false });

    expect((await markOnboardingNotRequiredAction(APPLICANT_ID)).success).toBe(false);
    expect(mockSuppressOnboarding).not.toHaveBeenCalled();
  });

  test("a malformed applicant id never reaches the service", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);

    expect((await markOnboardingNotRequiredAction("nope")).success).toBe(false);
    expect(mockSuppressOnboarding).not.toHaveBeenCalled();
  });

  test("user and branch come only from the session; success sends nothing", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ ...SESSION, branch: "Stuttgart" });
    mockSuppressOnboarding.mockResolvedValue({ outcome: "suppressed", reminderInFlight: false });

    const result = await markOnboardingNotRequiredAction(APPLICANT_ID);

    expect(mockSuppressOnboarding).toHaveBeenCalledWith(APPLICANT_ID, "office-user-1", "Stuttgart");
    expect(result.success && result.message).toContain("keine weiteren automatischen Erinnerungen");
    expect(mockSendInvitation).not.toHaveBeenCalled();
    expect(mockSendReminder).not.toHaveBeenCalled();
  });

  test("a reminder that was already in flight is called out explicitly", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockSuppressOnboarding.mockResolvedValue({ outcome: "suppressed", reminderInFlight: true });

    const result = await markOnboardingNotRequiredAction(APPLICANT_ID);

    expect(result.success && result.message).toContain("Eine Erinnerung war bereits in Versand");
  });

  test("repeating it is a harmless success", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockSuppressOnboarding.mockResolvedValue({ outcome: "already_suppressed", reminderInFlight: false });

    const result = await markOnboardingNotRequiredAction(APPLICANT_ID);

    expect(result.success && result.message).toContain("bereits als „nicht erforderlich“ markiert");
  });

  test("a submitted or exported applicant is refused with a pointer to support", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockSuppressOnboarding.mockResolvedValue({ outcome: "not_suppressible", reminderInFlight: false });

    const result = await markOnboardingNotRequiredAction(APPLICANT_ID);

    expect(result.success).toBe(false);
    expect(!result.success && result.error).toContain("Support");
  });

  test("an unknown or other-branch applicant is an error", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockSuppressOnboarding.mockResolvedValue({ outcome: "not_found", reminderInFlight: false });

    expect((await markOnboardingNotRequiredAction(APPLICANT_ID)).success).toBe(false);
  });

  test("an infrastructure failure returns a generic error", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockSuppressOnboarding.mockRejectedValue(new Error("db down"));

    expect(await markOnboardingNotRequiredAction(APPLICANT_ID)).toEqual({
      success: false,
      error: "Die Aktion konnte nicht ausgeführt werden. Bitte versuchen Sie es erneut.",
    });
  });
});
