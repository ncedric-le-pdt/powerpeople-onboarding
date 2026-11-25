import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { sendApplicantRecoveryEmail } from "@/lib/email/send-applicant-recovery-email";
import { sendDocumentReminderEmail, sendOfficeMissingDocumentsRequestEmail } from "@/lib/email/send-document-reminder-emails";
import { sendInvitationReminderEmail } from "@/lib/email/send-invitation-reminder-email";
import { sendZvooveInvitationEmail } from "@/lib/email/send-zvoove-invitation-email";

vi.mock("server-only", () => ({}));
const sendMock = vi.fn();
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: sendMock };
  },
}));

const URL_ = "https://bewerberbogen.power-people.eu/x/y";
const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  process.env.RECOVERY_EMAIL_FROM = "PowerPeople <onboarding@example.invalid>";
  process.env.RESEND_API_KEY = "test-key";
  process.env.NEXT_PUBLIC_APP_URL = "https://bewerberbogen.power-people.eu";
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.restoreAllMocks();
});

const throwNetwork = () => sendMock.mockRejectedValue(new Error("ECONNRESET to eva@example.invalid"));

describe("a thrown send is a failed result, never success, and is flagged ambiguous where callers hold a claim", () => {
  test("document reminder", async () => {
    throwNetwork();
    const result = await sendDocumentReminderEmail({ recipientEmail: "a@example.invalid", resumeUrl: URL_, missingDocumentLabels: ["Aufenthaltstitel"], idempotencyKey: "k" });
    expect(result).toMatchObject({ success: false, ambiguous: true });
    expect(result).not.toHaveProperty("messageId");
  });

  test("Zvoove invitation", async () => {
    throwNetwork();
    const result = await sendZvooveInvitationEmail({ recipientEmail: "a@example.invalid", invitationUrl: URL_, expiresInDays: 3, firstName: null, idempotencyKey: "k" });
    expect(result).toEqual({ success: false, code: "SEND_THREW", ambiguous: true });
  });

  test("invitation reminder keeps its legacy code", async () => {
    throwNetwork();
    const result = await sendInvitationReminderEmail({ variant: "start", linkUrl: URL_, expiresAt: new Date(), firstName: null, recipientEmail: "a@example.invalid", idempotencyKey: "k" });
    expect(result).toEqual({ success: false, code: "SEND_EXCEPTION" });
  });

  test("recovery never reports success", async () => {
    throwNetwork();
    const result = await sendApplicantRecoveryEmail({ recipientEmail: "a@example.invalid", rawRecoveryToken: "tok" });
    expect(result.success).toBe(false);
  });

  test("Office request returns an error result instead of throwing", async () => {
    throwNetwork();
    const result = await sendOfficeMissingDocumentsRequestEmail({ recipientEmail: "a@example.invalid", resumeUrl: URL_, missingDocumentLabels: ["x"] });
    expect(result.success).toBe(false);
  });

  test("the thrown message (which may echo the recipient) is never logged", async () => {
    throwNetwork();
    await sendApplicantRecoveryEmail({ recipientEmail: "eva@example.invalid", rawRecoveryToken: "tok" });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("eva@example.invalid");
  });
});

describe("definite provider errors are not ambiguous and keep the provider's own code", () => {
  test("Zvoove 4xx keeps the verbatim provider error name", async () => {
    sendMock.mockResolvedValue({ data: null, error: { name: "provider_rejected", statusCode: 422, message: "no" } });
    const result = await sendZvooveInvitationEmail({ recipientEmail: "a@example.invalid", invitationUrl: URL_, expiresInDays: 3, firstName: null, idempotencyKey: "k" });
    expect(result).toEqual({ success: false, code: "provider_rejected" });
  });

  test.each([
    ["internal_server_error", 500],
    ["application_error", 500],
    ["invalid_idempotent_request", 409],
    ["concurrent_idempotent_requests", 409],
  ])("reminder: %s (%i) is an unknown outcome, never success and never a definite failure", async (name, statusCode) => {
    sendMock.mockResolvedValue({ data: null, error: { name, statusCode, message: "x" } });
    const result = await sendDocumentReminderEmail({ recipientEmail: "a@example.invalid", resumeUrl: URL_, missingDocumentLabels: ["x"], idempotencyKey: "k" });
    expect(result).toMatchObject({ success: false, ambiguous: true });
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["rate_limit_exceeded", 429],
    ["validation_error", 422],
    ["invalid_api_key", 403],
  ])("reminder: %s (%i) is a definite rejection (retryable), not ambiguous", async (name, statusCode) => {
    sendMock.mockResolvedValue({ data: null, error: { name, statusCode, message: "x" } });
    const result = await sendDocumentReminderEmail({ recipientEmail: "a@example.invalid", resumeUrl: URL_, missingDocumentLabels: ["x"], idempotencyKey: "k" });
    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty("ambiguous");
  });

  test("the idempotency key still reaches the provider for the automatic reminder and not for the Office request", async () => {
    sendMock.mockResolvedValue({ data: { id: "m" }, error: null });
    await sendDocumentReminderEmail({ recipientEmail: "a@example.invalid", resumeUrl: URL_, missingDocumentLabels: ["x"], idempotencyKey: "stable" });
    await sendOfficeMissingDocumentsRequestEmail({ recipientEmail: "a@example.invalid", resumeUrl: URL_, missingDocumentLabels: ["x"] });
    expect(sendMock.mock.calls[0][1]).toEqual({ idempotencyKey: "stable" });
    expect(sendMock.mock.calls[1][1]).toBeUndefined();
  });
});
