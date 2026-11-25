import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { sendMock } = vi.hoisted(() => ({ sendMock: vi.fn() }));
vi.mock("@/lib/email/client", () => ({ getResendClient: () => ({ emails: { send: sendMock } }) }));

import { sendInformationRequestEmail } from "@/lib/email/send-information-request-email";
import { buildInformationRequestEmail } from "@/lib/email/templates/information-request";

const RAW = "SECRET_TOKEN_VALUE";
const URL = `https://app.example.invalid/rueckfrage/${RAW}`;
const INPUT = {
  message: "Bitte nennen Sie Ihre Steuer-ID.\nDanke!",
  responseUrl: URL,
  expiresAt: new Date("2026-12-01T12:00:00Z"),
  recipientEmail: "  Erika@Example.invalid ",
  idempotencyKey: "information-request:delivery-1",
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

const logged = () => JSON.stringify(errorSpy.mock.calls);

describe("buildInformationRequestEmail", () => {
  const email = buildInformationRequestEmail(INPUT);

  test("contains the Office message, the response link and the expiry in text and html", () => {
    expect(email.subject).toBe("Rückfrage zu Ihrer Bewerbung bei Power People");
    expect(email.text).toContain("Bitte nennen Sie Ihre Steuer-ID.\nDanke!");
    expect(email.text).toContain(URL);
    expect(email.text).toContain("01.12.2026");
    expect(email.html).toContain(`href="${URL}"`);
    expect(email.html).toContain("Bitte nennen Sie Ihre Steuer-ID.<br>Danke!");
    expect(email.html).toContain("01.12.2026");
  });

  test("escapes the message and the link so Office text can never inject markup", () => {
    const hostile = buildInformationRequestEmail({
      ...INPUT,
      message: `<script>alert("x")</script> & "quote"`,
      responseUrl: `https://app.example.invalid/rueckfrage/a"onmouseover="x`,
    });
    expect(hostile.html).not.toContain("<script>");
    expect(hostile.html).toContain("&lt;script&gt;");
    expect(hostile.html).toContain("&amp; &quot;quote&quot;");
    expect(hostile.html).not.toContain(`a"onmouseover`);
  });

  test("never contains applicant identifying detail beyond the message", () => {
    expect(email.html).not.toMatch(/@example\.invalid/);
  });
});

describe("sendInformationRequestEmail", () => {
  test("accepted: normalizes the recipient and passes the provider idempotency key", async () => {
    sendMock.mockResolvedValue({ data: { id: "msg_1" }, error: null });
    await expect(sendInformationRequestEmail(INPUT)).resolves.toEqual({ status: "accepted", messageId: "msg_1" });
    const [payload, options] = sendMock.mock.calls[0];
    expect(payload.to).toBe("erika@example.invalid");
    expect(payload.from).toBe("Power People <no-reply@example.invalid>");
    expect(payload.text).toContain(URL);
    expect(options).toEqual({ idempotencyKey: "information-request:delivery-1" });
  });

  test("a client error from the provider is a confirmed rejection and logs no personal data", async () => {
    sendMock.mockResolvedValue({
      data: null,
      error: { name: "validation_error", message: "Invalid `to` field erika@example.invalid", statusCode: 422 },
    });
    await expect(sendInformationRequestEmail(INPUT)).resolves.toEqual({ status: "rejected", code: "validation_error" });
    expect(logged()).not.toContain("erika@example.invalid");
    expect(logged()).not.toContain(RAW);
  });

  test.each(["internal_server_error", "application_error", "concurrent_idempotent_requests"])(
    "provider error %s is an UNKNOWN outcome, never reported as failed or sent",
    async (name) => {
      sendMock.mockResolvedValue({ data: null, error: { name, message: "x", statusCode: 500 } });
      expect((await sendInformationRequestEmail(INPUT)).status).toBe("unknown");
    },
  );

  test("a thrown request (network / timeout) is UNKNOWN, is not retried and logs no token", async () => {
    sendMock.mockRejectedValue(new Error(`socket hang up for ${URL}`));
    await expect(sendInformationRequestEmail(INPUT)).resolves.toEqual({ status: "unknown", code: "SEND_THREW" });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(logged()).not.toContain(RAW);
  });

  test("missing sender config or an empty recipient is a rejection before any provider call", async () => {
    delete process.env.RECOVERY_EMAIL_FROM;
    await expect(sendInformationRequestEmail(INPUT)).resolves.toEqual({ status: "rejected", code: "MISSING_SENDER_CONFIG" });
    process.env.RECOVERY_EMAIL_FROM = "PowerPeople <no-reply@example.invalid>";
    await expect(sendInformationRequestEmail({ ...INPUT, recipientEmail: "  " })).resolves.toEqual({
      status: "rejected",
      code: "INVALID_INPUT",
    });
    expect(sendMock).not.toHaveBeenCalled();
  });
});
