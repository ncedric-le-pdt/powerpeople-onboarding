import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import { sendInvitationReminderEmail } from "@/lib/email/send-invitation-reminder-email";
import { buildInvitationReminderEmail } from "@/lib/email/templates/invitation-reminder";

vi.mock("server-only", () => ({}));

const sendMock = vi.fn();
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: sendMock };
  },
}));

const ORIGINAL_ENV = { ...process.env };
const EXPIRES = new Date("2026-10-07T10:30:00Z");
const BASE = {
  variant: "start" as const,
  linkUrl: "https://bewerberbogen.power-people.eu/onboarding/recover/abc123",
  expiresAt: EXPIRES,
  firstName: "Eva",
  recipientEmail: "Eva@Example.invalid",
  idempotencyKey: "invitation-reminder:rem-1",
};

describe("buildInvitationReminderEmail", () => {
  test("start variant: asks to start, includes link, expiry and greeting", () => {
    const { subject, html, text } = buildInvitationReminderEmail(BASE);
    expect(subject).toContain("starten");
    expect(html).toContain("Onboarding starten");
    expect(html).toContain(BASE.linkUrl);
    expect(text).toContain(BASE.linkUrl);
    expect(text).toContain("Hallo Eva,");
    expect(text).toContain("07.10.2026");
  });

  test("continue variant: asks to continue, never says 'start'", () => {
    const { subject, html, text } = buildInvitationReminderEmail({ ...BASE, variant: "continue" });
    expect(subject).toContain("schließen Sie Ihr PowerPeople-Onboarding ab");
    expect(html).toContain("Onboarding fortsetzen");
    expect(`${html}${text}`).not.toContain("Onboarding starten");
  });

  test("escapes the name and URL in HTML", () => {
    const { html } = buildInvitationReminderEmail({ ...BASE, firstName: "<b>Eva</b>", linkUrl: "https://x.invalid/?a=1&b=\"2\"" });
    expect(html).not.toContain("<b>Eva</b>");
    expect(html).toContain("&lt;b&gt;Eva&lt;/b&gt;");
    expect(html).toContain("&amp;b=&quot;2&quot;");
  });

  test("reveals no applicant identity beyond the first name", () => {
    const { html, text } = buildInvitationReminderEmail({ ...BASE, firstName: null });
    expect(text.startsWith("Hallo,")).toBe(true);
    expect(html).not.toMatch(/Personalnummer|zvoove/i);
  });
});

describe("sendInvitationReminderEmail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.RECOVERY_EMAIL_FROM = "PowerPeople <onboarding@example.invalid>";
    process.env.RESEND_API_KEY = "test-key";
  });
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  test("sends to the normalized recipient with the caller's idempotency key", async () => {
    sendMock.mockResolvedValueOnce({ data: { id: "m" }, error: null });
    expect(await sendInvitationReminderEmail(BASE)).toEqual({ success: true });
    const [payload, options] = sendMock.mock.calls[0];
    expect(payload.to).toBe("eva@example.invalid");
    expect(options).toEqual({ idempotencyKey: "invitation-reminder:rem-1" });
  });

  test("provider error is a failure with a safe code", async () => {
    sendMock.mockResolvedValueOnce({ data: null, error: { name: "rate_limit_exceeded" } });
    expect(await sendInvitationReminderEmail(BASE)).toEqual({ success: false, code: "rate_limit_exceeded" });
  });

  test("a thrown provider exception is a failure, not an unhandled rejection", async () => {
    sendMock.mockRejectedValueOnce(new Error("network"));
    expect(await sendInvitationReminderEmail(BASE)).toEqual({ success: false, code: "SEND_EXCEPTION" });
  });

  test("missing sender config fails closed without calling Resend", async () => {
    delete process.env.RECOVERY_EMAIL_FROM;
    expect(await sendInvitationReminderEmail(BASE)).toEqual({ success: false, code: "MISSING_SENDER_CONFIG" });
    expect(sendMock).not.toHaveBeenCalled();
  });

  test("never logs the recipient or the link", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    sendMock.mockResolvedValueOnce({ data: null, error: { name: "boom" } });
    await sendInvitationReminderEmail(BASE);
    expect(JSON.stringify(spy.mock.calls)).not.toMatch(/eva@|abc123/i);
    spy.mockRestore();
  });
});
