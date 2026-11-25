import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import { sendZvooveInvitationEmail } from "@/lib/email/send-zvoove-invitation-email";

vi.mock("server-only", () => ({}));

// Mocks the "resend" package itself (not lib/email/client.ts) so
// getResendClient()'s own real env-var check (RESEND_API_KEY) still
// runs for real — only the actual network call is replaced. A plain
// class (not an arrow-function vi.fn() implementation, which cannot be
// invoked with `new`) so `new Resend(apiKey)` in client.ts works exactly
// like the real constructor.
const sendMock = vi.fn();
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: sendMock };
  },
}));

const ORIGINAL_ENV = { ...process.env };

const BASE_INPUT = {
  recipientEmail: "Jasin@Example.invalid",
  invitationUrl: "https://bewerberbogen.power-people.eu/onboarding/recover/abc123",
  expiresInDays: 3,
  firstName: "Jasin",
  idempotencyKey: "zvoove-invitation:attempt-1",
};

describe("sendZvooveInvitationEmail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.RECOVERY_EMAIL_FROM = "PowerPeople <onboarding@example.invalid>";
    process.env.RESEND_API_KEY = "test-key";
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  test("sends with the normalized recipient email and the caller's idempotency key", async () => {
    sendMock.mockResolvedValueOnce({ data: { id: "msg-1" }, error: null });

    const result = await sendZvooveInvitationEmail(BASE_INPUT);

    expect(result).toEqual({ success: true, messageId: "msg-1" });
    expect(sendMock).toHaveBeenCalledTimes(1);
    const [payload, options] = sendMock.mock.calls[0];
    expect(payload.to).toBe("jasin@example.invalid");
    expect(payload.from).toBe("Power People <onboarding@example.invalid>");
    expect(options).toEqual({ idempotencyKey: "zvoove-invitation:attempt-1" });
  });

  test("two different attempts use two different idempotency keys", async () => {
    sendMock.mockResolvedValue({ data: { id: "msg" }, error: null });

    await sendZvooveInvitationEmail({ ...BASE_INPUT, idempotencyKey: "zvoove-invitation:attempt-1" });
    await sendZvooveInvitationEmail({ ...BASE_INPUT, idempotencyKey: "zvoove-invitation:attempt-2" });

    expect(sendMock.mock.calls[0][1]).toEqual({ idempotencyKey: "zvoove-invitation:attempt-1" });
    expect(sendMock.mock.calls[1][1]).toEqual({ idempotencyKey: "zvoove-invitation:attempt-2" });
  });

  test("missing RECOVERY_EMAIL_FROM fails closed with a safe code, never calling Resend", async () => {
    delete process.env.RECOVERY_EMAIL_FROM;

    const result = await sendZvooveInvitationEmail(BASE_INPUT);

    expect(result).toEqual({ success: false, code: "MISSING_SENDER_CONFIG" });
    expect(sendMock).not.toHaveBeenCalled();
  });

  test("missing RESEND_API_KEY fails closed with a safe code, never calling Resend", async () => {
    delete process.env.RESEND_API_KEY;

    const result = await sendZvooveInvitationEmail(BASE_INPUT);

    expect(result).toEqual({ success: false, code: "MISSING_API_KEY_CONFIG" });
    expect(sendMock).not.toHaveBeenCalled();
  });

  test("a provider error is reported by its closed error code", async () => {
    sendMock.mockResolvedValueOnce({ data: null, error: { name: "invalid_idempotent_request" } });

    const result = await sendZvooveInvitationEmail(BASE_INPUT);

    expect(result).toEqual({ success: false, code: "invalid_idempotent_request" });
  });

  test("an empty/blank recipient email fails closed without calling Resend", async () => {
    const result = await sendZvooveInvitationEmail({ ...BASE_INPUT, recipientEmail: "   " });

    expect(result).toEqual({ success: false, code: "INVALID_INPUT" });
    expect(sendMock).not.toHaveBeenCalled();
  });

  test("never logs the recipient email or invitation URL on failure", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    sendMock.mockResolvedValueOnce({ data: null, error: { name: "internal_server_error" } });

    await sendZvooveInvitationEmail(BASE_INPUT);

    for (const call of consoleErrorSpy.mock.calls) {
      const serialized = JSON.stringify(call);
      expect(serialized).not.toContain(BASE_INPUT.recipientEmail.toLowerCase());
      expect(serialized).not.toContain(BASE_INPUT.invitationUrl);
    }
    consoleErrorSpy.mockRestore();
  });
});
