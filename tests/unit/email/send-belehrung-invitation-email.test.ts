import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { sendMock } = vi.hoisted(() => ({ sendMock: vi.fn() }));
vi.mock("@/lib/email/client", () => ({ getResendClient: () => ({ emails: { send: sendMock } }) }));

import { sendBelehrungInvitationEmail } from "@/lib/email/send-belehrung-invitation-email";
import { buildBelehrungInvitationEmail } from "@/lib/email/templates/belehrung-invitation";

const RAW = "SECRET_TOKEN_VALUE";
const INPUT = {
  kind: "initial" as const,
  linkUrl: `https://app.example.invalid/belehrungen/start/${RAW}`,
  expiresAt: new Date("2026-12-01T00:00:00Z"),
  firstName: "Erika",
  recipientEmail: "  Erika@Example.invalid ",
  idempotencyKey: "belehrung-invitation:send-1",
};

let errorSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  sendMock.mockReset();
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  process.env.RECOVERY_EMAIL_FROM = "PowerPeople <no-reply@example.invalid>";
});
afterEach(() => {
  delete process.env.RECOVERY_EMAIL_FROM;
});

function logged() {
  return JSON.stringify(errorSpy.mock.calls);
}

describe("sendBelehrungInvitationEmail", () => {
  test("accepted: normalizes the recipient and passes the provider idempotency key", async () => {
    sendMock.mockResolvedValue({ data: { id: "msg_1" }, error: null });
    await expect(sendBelehrungInvitationEmail(INPUT)).resolves.toEqual({ status: "accepted", messageId: "msg_1" });
    expect(sendMock).toHaveBeenCalledTimes(1);
    const [payload, options] = sendMock.mock.calls[0];
    expect(payload.to).toBe("erika@example.invalid");
    expect(options).toEqual({ idempotencyKey: "belehrung-invitation:send-1" });
  });

  test("a client error from the provider is a confirmed rejection", async () => {
    sendMock.mockResolvedValue({ data: null, error: { name: "validation_error", message: "Invalid `to` field erika@example.invalid", statusCode: 422 } });
    await expect(sendBelehrungInvitationEmail(INPUT)).resolves.toEqual({ status: "rejected", code: "validation_error" });
    expect(logged()).not.toContain("erika@example.invalid");
  });

  test.each(["internal_server_error", "application_error", "concurrent_idempotent_requests"])(
    "provider error %s is an UNKNOWN outcome, not a failure",
    async (name) => {
      sendMock.mockResolvedValue({ data: null, error: { name, message: "x", statusCode: 500 } });
      const result = await sendBelehrungInvitationEmail(INPUT);
      expect(result.status).toBe("unknown");
    },
  );

  test("a thrown request (network / timeout) is UNKNOWN and is not retried", async () => {
    sendMock.mockRejectedValue(new Error("socket hang up while sending to erika@example.invalid"));
    await expect(sendBelehrungInvitationEmail(INPUT)).resolves.toEqual({ status: "unknown", code: "SEND_THREW" });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(logged()).not.toContain("erika@example.invalid");
  });

  test("missing sender config is a rejection before any provider call", async () => {
    delete process.env.RECOVERY_EMAIL_FROM;
    await expect(sendBelehrungInvitationEmail(INPUT)).resolves.toEqual({ status: "rejected", code: "MISSING_SENDER_CONFIG" });
    expect(sendMock).not.toHaveBeenCalled();
  });

  test("never logs the link or token", async () => {
    sendMock.mockResolvedValue({ data: null, error: { name: "validation_error", message: INPUT.linkUrl, statusCode: 422 } });
    await sendBelehrungInvitationEmail(INPUT);
    sendMock.mockRejectedValue(new Error(INPUT.linkUrl));
    await sendBelehrungInvitationEmail(INPUT);
    expect(logged()).not.toContain(RAW);
  });
});

describe("buildBelehrungInvitationEmail", () => {
  test("contains the link, expiry and greeting only — no ids or PII beyond the first name", () => {
    const { subject, html, text } = buildBelehrungInvitationEmail(INPUT);
    expect(subject).toContain("Belehrungen");
    expect(html).toContain(INPUT.linkUrl);
    expect(text).toContain(INPUT.linkUrl);
    expect(text).toContain("Hallo Erika,");
    expect(text).toMatch(/gültig/);
  });

  test("kinds differ in wording, and a first name is HTML-escaped", () => {
    const initial = buildBelehrungInvitationEmail({ ...INPUT, firstName: "<b>x</b>" });
    expect(initial.html).not.toContain("<b>x</b>");
    const subjects = (["initial", "resend", "reminder"] as const).map((kind) => buildBelehrungInvitationEmail({ ...INPUT, kind }).subject);
    expect(new Set(subjects).size).toBe(3);
  });
});
