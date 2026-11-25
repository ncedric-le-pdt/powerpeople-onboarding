import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { classifyResendError } from "@/lib/email/resend-error-diagnostic";
import { sendDocumentReminderEmail } from "@/lib/email/send-document-reminder-emails";

vi.mock("server-only", () => ({}));

const sendMock = vi.fn();
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: sendMock };
  },
}));

const RECIPIENT = "jane.doe@secret-recipient.example";
const SENDER = "PowerPeople <onboarding@secret-sender.example>";
const URL_IN_MESSAGE = "https://bewerberbogen.example/onboarding/recover/Zk3Qx9LmN2pR7sT4vW8yB1cD5eF6gH0j";
const TOKEN = "Zk3Qx9LmN2pR7sT4vW8yB1cD5eF6gH0jA2b3C4d5E6f7";
const APPLICANT_ID = "3f2c8a14-9b7d-4e61-a5c0-1d2e3f4a5b6c";

function serialized(value: unknown): string {
  return JSON.stringify(value);
}

describe("classifyResendError", () => {
  test("retains the provider error name and status code", () => {
    expect(classifyResendError({ name: "rate_limit_exceeded", message: "x", statusCode: 429 })).toEqual({
      code: "rate_limit_exceeded",
      statusCode: 429,
      classification: "rate_limit",
    });
  });

  test("handles a null or invalid status code", () => {
    expect(classifyResendError({ name: "application_error", message: "x", statusCode: null }).statusCode).toBeNull();
    expect(classifyResendError({ name: "application_error", statusCode: 99999 }).statusCode).toBeNull();
    expect(classifyResendError({ name: "application_error", statusCode: "422" }).statusCode).toBeNull();
    expect(classifyResendError({}).statusCode).toBeNull();
  });

  test("validation_error with no recognizable message is generic, not invalid_recipient", () => {
    const result = classifyResendError({ name: "validation_error", message: "Something odd happened", statusCode: 422 });
    expect(result).toEqual({ code: "validation_error", statusCode: 422, classification: "unknown_validation" });
    expect(classifyResendError({ name: "validation_error", statusCode: 422 }).classification).toBe("unknown_validation");
  });

  test("validation_error maps to a field-specific class only on an allowlisted field marker", () => {
    expect(
      classifyResendError({ name: "validation_error", message: "Invalid `to` field. The email address needs to be valid." }).classification,
    ).toBe("invalid_recipient");
    expect(classifyResendError({ name: "validation_error", message: "Invalid `from` field." }).classification).toBe("invalid_sender");
    expect(classifyResendError({ name: "validation_error", message: "Invalid `subject` field." }).classification).toBe("invalid_parameter");
    expect(classifyResendError({ name: "validation_error", message: "Invalid `to` and `from` fields." }).classification).toBe(
      "invalid_parameter",
    );
    expect(classifyResendError({ name: "validation_error", message: "The example.com domain is not verified." }).classification).toBe(
      "unverified_sender_domain",
    );
    expect(
      classifyResendError({ name: "validation_error", message: "You can only send testing emails to your own email address." })
        .classification,
    ).toBe("recipient_restricted");
  });

  test.each([
    ["invalid_idempotency_key", "idempotency"],
    ["invalid_idempotent_request", "idempotency"],
    ["concurrent_idempotent_requests", "idempotency"],
    ["rate_limit_exceeded", "rate_limit"],
    ["daily_quota_exceeded", "quota"],
    ["monthly_quota_exceeded", "quota"],
    ["internal_server_error", "provider_internal"],
    ["application_error", "provider_internal"],
    ["invalid_from_address", "invalid_sender"],
    ["missing_required_field", "missing_required_field"],
    ["invalid_api_key", "authentication"],
  ])("%s classifies as %s", (name, expected) => {
    expect(classifyResendError({ name, message: "m", statusCode: 400 }).classification).toBe(expected);
  });

  test("an unrecognized provider name is not copied", () => {
    const result = classifyResendError({ name: `weird_${RECIPIENT}`, message: "m", statusCode: 500 });
    expect(result).toEqual({ code: "unrecognized", statusCode: 500, classification: "unknown" });
  });

  test.each([
    ["recipient email", `Invalid \`to\` field. ${RECIPIENT} is not valid`],
    ["sender email", `Invalid \`from\` field: ${SENDER}`],
    ["url", `Bad link ${URL_IN_MESSAGE}`],
    ["token", `token ${TOKEN} rejected`],
    ["applicant id", `applicant ${APPLICANT_ID} unknown`],
    ["arbitrary text", "Zebra-Quokka-Unique-Marker-1234"],
  ])("never leaks a %s from the provider message", (_label, message) => {
    for (const name of ["validation_error", "invalid_parameter", "application_error", "bogus"]) {
      const out = serialized(classifyResendError({ name, message, statusCode: 422 }));
      for (const secret of [RECIPIENT, "secret-recipient", SENDER, "secret-sender", URL_IN_MESSAGE, "bewerberbogen", TOKEN, APPLICANT_ID, "Zebra-Quokka"]) {
        expect(out).not.toContain(secret);
      }
      expect(out).not.toContain("message");
    }
  });
});

describe("sendDocumentReminderEmail failure logging", () => {
  const ORIGINAL_ENV = { ...process.env };
  const INPUT = {
    recipientEmail: RECIPIENT,
    resumeUrl: URL_IN_MESSAGE,
    missingDocumentLabels: ["Infektionsschutzbelehrung"],
    idempotencyKey: `automatic-document-reminder:infection_protection:${APPLICANT_ID}`,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.RECOVERY_EMAIL_FROM = SENDER;
    process.env.RESEND_API_KEY = "re_test_key";
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  test("logs only safe diagnostic metadata and still returns the generic failure", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    sendMock.mockResolvedValue({
      data: null,
      error: { name: "validation_error", statusCode: 422, message: `Invalid \`to\` field ${RECIPIENT} ${URL_IN_MESSAGE} ${TOKEN}` },
    });

    const result = await sendDocumentReminderEmail(INPUT);

    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty("messageId");
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith("Failed to send automatic document reminder email", {
      code: "validation_error",
      statusCode: 422,
      classification: "invalid_recipient",
      correlationId: expect.any(String),
    });
    const logged = serialized(errorSpy.mock.calls);
    for (const secret of [RECIPIENT, SENDER, URL_IN_MESSAGE, TOKEN, APPLICANT_ID, "secret-recipient"]) {
      expect(logged).not.toContain(secret);
    }
  });

  test("success path is unchanged and logs nothing", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    sendMock.mockResolvedValue({ data: { id: "msg_1" }, error: null });

    const result = await sendDocumentReminderEmail(INPUT);

    expect(result).toEqual({ success: true, messageId: "msg_1" });
    expect(errorSpy).not.toHaveBeenCalled();
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][1]).toEqual({ idempotencyKey: INPUT.idempotencyKey });
  });
});
