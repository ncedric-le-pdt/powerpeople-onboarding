import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockVerifyOfficeSession, mockRecordCorrection, mockProcessCandidate } = vi.hoisted(() => ({
  mockVerifyOfficeSession: vi.fn(),
  mockRecordCorrection: vi.fn(),
  mockProcessCandidate: vi.fn(),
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

import { correctInboundEmailAction } from "@/app/office/(dashboard)/invitations/actions";

const CANDIDATE_ID = "aaaaaaaa-1111-1111-1111-111111111111";
const SESSION = { valid: true, userId: "office-user-1", email: "office@example.invalid", fullName: "Office", branch: "Mannheim" };

beforeEach(() => {
  mockVerifyOfficeSession.mockReset();
  mockRecordCorrection.mockReset();
  mockProcessCandidate.mockReset();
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

    const result = await correctInboundEmailAction(CANDIDATE_ID, "  Person@Example.INVALID ");

    expect(mockRecordCorrection).toHaveBeenCalledWith(CANDIDATE_ID, "person@example.invalid", "office-user-1", "Hannover");
    expect(mockProcessCandidate).toHaveBeenCalledWith(CANDIDATE_ID, "candidate_id");
    expect(result).toEqual({ success: true, message: expect.stringContaining("Einladung wird automatisch") });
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
