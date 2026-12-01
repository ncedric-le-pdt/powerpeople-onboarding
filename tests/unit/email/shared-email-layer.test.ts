import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { buildApplicantRecoveryEmail } from "@/lib/email/templates/applicant-recovery";
import { buildBelehrungInvitationEmail } from "@/lib/email/templates/belehrung-invitation";
import { buildDocumentRejectionEmail } from "@/lib/email/templates/document-rejection";
import { buildDocumentReminderEmail, buildInfectionProtectionReminderEmail } from "@/lib/email/templates/document-reminder";
import { buildInformationRequestEmail } from "@/lib/email/templates/information-request";
import { buildInvitationReminderEmail } from "@/lib/email/templates/invitation-reminder";
import { buildLohnRejectionBranchEmail } from "@/lib/email/templates/lohn-rejection-branch";
import { buildOfficeMissingDocumentsRequestEmail } from "@/lib/email/templates/office-missing-documents-request";
import { buildZvooveInvitationEmail } from "@/lib/email/templates/zvoove-invitation";
import { extractEmailAddress, isSafeEmailUrl, resolveEmailSender } from "@/lib/email/config";
import { EmailContentError, renderEmail } from "@/lib/email/layout";
import { deliverEmail } from "@/lib/email/deliver";
import { INFECTION_PROTECTION_INSTRUCTION_URL } from "@/lib/onboarding/document-requirements";

vi.mock("server-only", () => ({}));

const sendMock = vi.fn();
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: sendMock };
  },
}));

const URL_ = "https://bewerberbogen.power-people.eu/onboarding/recover/tok-123";
const NOTE = "(Falls Sie noch keine Infektionsschutzbelehrung haben, können Sie sie hier online absolvieren.)";
const PROVIDER_URL = "https://www.dein-gesundheitszeugnis.de/products/infektionsschutz-erstbelehrung";

const ALL_TEMPLATES = {
  recovery: () => buildApplicantRecoveryEmail({ recoveryUrl: URL_, expiresInMinutes: 30 }),
  zvoove: () => buildZvooveInvitationEmail({ invitationUrl: URL_, expiresInDays: 3, firstName: "Eva" }),
  reminderStart: () => buildInvitationReminderEmail({ variant: "start", linkUrl: URL_, expiresAt: new Date("2026-12-01T10:00:00Z"), firstName: "Eva" }),
  reminderContinue: () => buildInvitationReminderEmail({ variant: "continue", linkUrl: URL_, expiresAt: new Date("2026-12-01T10:00:00Z"), firstName: null }),
  docReminder: () => buildDocumentReminderEmail({ resumeUrl: URL_, missingDocumentLabels: ["Aufenthaltstitel"] }),
  infectionReminder: () => buildInfectionProtectionReminderEmail({ resumeUrl: URL_, missingDocumentLabels: ["Infektionsschutzbelehrung"] }),
  officeRequest: () => buildOfficeMissingDocumentsRequestEmail({ resumeUrl: URL_, missingDocumentLabels: ["Aufenthaltstitel"] }),
  rejection: () => buildDocumentRejectionEmail({ resumeUrl: URL_, documentLabel: "Aufenthaltstitel", rejectionReason: "Unscharf" }),
  information: () => buildInformationRequestEmail({ message: "Bitte kurz antworten.", responseUrl: URL_, expiresAt: new Date("2026-12-01T10:00:00Z") }),
  belehrungInitial: () => buildBelehrungInvitationEmail({ kind: "initial", linkUrl: URL_, expiresAt: new Date("2026-12-01T10:00:00Z"), firstName: "Eva" }),
  belehrungResend: () => buildBelehrungInvitationEmail({ kind: "resend", linkUrl: URL_, expiresAt: null, firstName: null }),
  belehrungReminder: () => buildBelehrungInvitationEmail({ kind: "reminder", linkUrl: URL_, expiresAt: null, firstName: null }),
  lohnRejectionBranch: () =>
    buildLohnRejectionBranchEmail({
      applicantName: "Eva Muster",
      branch: "Mannheim",
      documentLabel: "Aufenthaltstitel",
      rejectionReason: "Unscharf",
      lohnStaffName: "Lena Lohn",
      rejectedAt: "01.12.2026, 11:00",
      officeUrl: URL_,
    }),
};

describe("every email type renders through the shared layout", () => {
  for (const [name, build] of Object.entries(ALL_TEMPLATES)) {
    test(`${name}: subject, html, text, link, language, width`, () => {
      const { subject, html, text } = build();
      expect(subject.length).toBeGreaterThan(5);
      expect(subject).not.toMatch(/[\r\n]/);
      expect(subject).not.toMatch(/!|^Re:|^Fwd:/);
      expect(html).toContain('<html lang="de">');
      expect(html).toContain("max-width:600px");
      expect(html).toContain('charset="utf-8"');
      expect(html).not.toMatch(/<img|<script|<form|<iframe/i);
      expect(html).toContain(URL_);
      expect(text).toContain(URL_);
      expect(text).toContain("Power People");
      expect(html).toContain("display:none"); // preheader
    });
  }

  test("no template mentions the retired provider", () => {
    for (const build of Object.values(ALL_TEMPLATES)) {
      const { html, text } = build();
      expect(`${html}${text}`).not.toContain("gotzg");
    }
  });
});

describe("Infektionsschutz sentence in missing-document emails", () => {
  const builders = {
    document_reminder: (labels: string[]) => buildDocumentReminderEmail({ resumeUrl: URL_, missingDocumentLabels: labels }),
    infection_reminder: (labels: string[]) => buildInfectionProtectionReminderEmail({ resumeUrl: URL_, missingDocumentLabels: labels }),
    office_request: (labels: string[]) => buildOfficeMissingDocumentsRequestEmail({ resumeUrl: URL_, missingDocumentLabels: labels }),
  };

  for (const [name, build] of Object.entries(builders)) {
    test(`${name}: shown directly under the document, whole sentence is the link, URL in text`, () => {
      const { html, text } = build(["Aufenthaltstitel", "Infektionsschutzbelehrung"]);
      expect(html).toContain(`<a href="${PROVIDER_URL}"`);
      expect(html).toMatch(new RegExp(`<a href="${PROVIDER_URL}"[^>]*>${NOTE.replace(/[().]/g, "\\$&")}</a>`));
      expect(html.indexOf("Infektionsschutzbelehrung</li>")).toBe(-1); // note follows the name inside the same <li>
      expect(html.indexOf("Infektionsschutzbelehrung")).toBeLessThan(html.indexOf(NOTE));
      expect(text).toContain(`- Infektionsschutzbelehrung\n  ${NOTE}\n  ${PROVIDER_URL}`);
      expect(text).toContain("Externer Anbieter");
      // only once, and not under the unrelated document
      expect(html.split(PROVIDER_URL).length - 1).toBe(1);
      expect(text).toContain("- Aufenthaltstitel\n- Infektionsschutzbelehrung");
    });

    test(`${name}: absent when only unrelated documents are missing`, () => {
      const { html, text } = build(["Aufenthaltstitel", "Arbeitserlaubnis"]);
      expect(`${html}${text}`).not.toContain("dein-gesundheitszeugnis");
      expect(`${html}${text}`).not.toContain("Falls Sie noch keine");
    });
  }

  test("the link comes from the one shared constant", () => {
    expect(INFECTION_PROTECTION_INSTRUCTION_URL).toBe(PROVIDER_URL);
  });

  test("not part of non-list emails", () => {
    const { html, text } = buildDocumentRejectionEmail({ resumeUrl: URL_, documentLabel: "Infektionsschutzbelehrung", rejectionReason: "x" });
    expect(`${html}${text}`).not.toContain("dein-gesundheitszeugnis");
  });
});

describe("escaping and link safety", () => {
  test("dynamic text is escaped in html and verbatim in text", () => {
    const { html, text } = buildInformationRequestEmail({
      message: `<script>alert("x")</script> & 'q'`,
      responseUrl: URL_,
      expiresAt: new Date("2026-12-01T10:00:00Z"),
    });
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;");
    expect(text).toContain(`<script>alert("x")</script> & 'q'`);
  });

  test("a first name cannot inject markup", () => {
    const { html } = buildZvooveInvitationEmail({ invitationUrl: URL_, expiresInDays: 1, firstName: "<b>x</b>" });
    expect(html).not.toContain("<b>x</b>");
  });

  test("unsafe link schemes are rejected", () => {
    for (const bad of ["javascript:alert(1)", "http://evil.example/x", "/relative", "https://user:pw@x.example/", "https://x.example/a b", ""]) {
      expect(isSafeEmailUrl(bad)).toBe(false);
      expect(() => renderEmail({ subject: "s", preheader: "p", greeting: "g", reason: "r", blocks: [{ type: "button", label: "l", url: bad }] })).toThrow(EmailContentError);
    }
    expect(isSafeEmailUrl("https://bewerberbogen.power-people.eu/a?b=1&c=2")).toBe(true);
    expect(isSafeEmailUrl("http://localhost:3000/a")).toBe(true);
  });
});

describe("sender identity", () => {
  test("uses the Power People display name and the configured address", () => {
    expect(resolveEmailSender({ RECOVERY_EMAIL_FROM: "PowerPeople <onboarding@example.invalid>" })?.from).toBe("Power People <onboarding@example.invalid>");
    expect(resolveEmailSender({ RECOVERY_EMAIL_FROM: "onboarding@example.invalid" })?.from).toBe("Power People <onboarding@example.invalid>");
  });
  test("Reply-To only when valid", () => {
    expect(resolveEmailSender({ RECOVERY_EMAIL_FROM: "a@example.invalid", EMAIL_REPLY_TO: "hr@example.invalid" })?.replyTo).toBe("hr@example.invalid");
    expect(resolveEmailSender({ RECOVERY_EMAIL_FROM: "a@example.invalid", EMAIL_REPLY_TO: "nope" })?.replyTo).toBeUndefined();
  });
  test("rejects header injection and invalid values", () => {
    expect(extractEmailAddress("a@example.invalid\r\nBcc: x@example.invalid")).toBeNull();
    expect(extractEmailAddress("not-an-address")).toBeNull();
    expect(resolveEmailSender({})).toBeNull();
  });
});

describe("deliverEmail", () => {
  const ORIGINAL_ENV = { ...process.env };
  const BASE = {
    type: "zvoove_invitation" as const,
    recipientEmail: "Eva@Example.invalid",
    build: ALL_TEMPLATES.zvoove,
    automated: true,
    operationName: "Failed to send test email",
    idempotencyKey: "k-1",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.RECOVERY_EMAIL_FROM = "PowerPeople <onboarding@example.invalid>";
    process.env.RESEND_API_KEY = "test-key";
    delete process.env.EMAIL_REPLY_TO;
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  test("sends html + text with standard metadata and no forged transport headers", async () => {
    sendMock.mockResolvedValueOnce({ data: { id: "msg-1" }, error: null });
    const outcome = await deliverEmail(BASE);
    expect(outcome).toMatchObject({ status: "accepted", messageId: "msg-1" });
    const [payload, options] = sendMock.mock.calls[0];
    expect(payload.from).toBe("Power People <onboarding@example.invalid>");
    expect(payload.to).toBe("eva@example.invalid");
    expect(payload.html).toContain("<html");
    expect(payload.text.length).toBeGreaterThan(10);
    expect(payload.headers).toEqual({ "Content-Language": "de", "Auto-Submitted": "auto-generated" });
    for (const forbidden of ["Message-ID", "Date", "Return-Path", "DKIM-Signature", "List-Unsubscribe", "X-Spam-Status", "Received"]) {
      expect(Object.keys(payload.headers)).not.toContain(forbidden);
    }
    expect(payload.tags).toEqual([
      { name: "email_type", value: "zvoove_invitation" },
      { name: "template_version", value: expect.stringMatching(/^[A-Za-z0-9_-]+$/) },
    ]);
    expect(options).toEqual({ idempotencyKey: "k-1" });
  });

  test("person-triggered sends are not marked auto-generated and may be repeatable", async () => {
    sendMock.mockResolvedValueOnce({ data: { id: "m" }, error: null });
    await deliverEmail({ ...BASE, automated: false, idempotencyKey: undefined });
    const [payload, options] = sendMock.mock.calls[0];
    expect(payload.headers).toEqual({ "Content-Language": "de" });
    expect(options).toBeUndefined();
  });

  test("Reply-To is added only when configured", async () => {
    process.env.EMAIL_REPLY_TO = "hr@example.invalid";
    sendMock.mockResolvedValueOnce({ data: { id: "m" }, error: null });
    await deliverEmail(BASE);
    expect(sendMock.mock.calls[0][0].replyTo).toBe("hr@example.invalid");
  });

  test("an invalid link rejects before anything is sent", async () => {
    const outcome = await deliverEmail({ ...BASE, build: () => buildZvooveInvitationEmail({ invitationUrl: "javascript:x", expiresInDays: 1, firstName: null }) });
    expect(outcome).toMatchObject({ status: "rejected", code: "INVALID_LINK" });
    expect(sendMock).not.toHaveBeenCalled();
  });

  test("a recipient with a line break is rejected", async () => {
    const outcome = await deliverEmail({ ...BASE, recipientEmail: "a@example.invalid\nBcc: b@example.invalid" });
    expect(outcome).toMatchObject({ status: "rejected", code: "INVALID_INPUT" });
    expect(sendMock).not.toHaveBeenCalled();
  });

  test("a subject containing a line break is rejected", async () => {
    const outcome = await deliverEmail({ ...BASE, build: () => ({ subject: "a\nBcc: x", html: "<p>x</p>", text: "x" }) });
    expect(outcome).toMatchObject({ status: "rejected", code: "INVALID_CONTENT" });
  });

  test("missing config is rejected without sending", async () => {
    delete process.env.RECOVERY_EMAIL_FROM;
    expect(await deliverEmail(BASE)).toMatchObject({ status: "rejected", code: "MISSING_SENDER_CONFIG" });
    process.env.RECOVERY_EMAIL_FROM = "a@example.invalid";
    delete process.env.RESEND_API_KEY;
    expect(await deliverEmail(BASE)).toMatchObject({ status: "rejected", code: "MISSING_API_KEY_CONFIG" });
    expect(sendMock).not.toHaveBeenCalled();
  });

  test("4xx is rejected, 5xx and a throw are unknown, never accepted", async () => {
    sendMock.mockResolvedValueOnce({ data: null, error: { name: "validation_error", statusCode: 422, message: "Invalid `to` field" } });
    expect(await deliverEmail(BASE)).toMatchObject({ status: "rejected", code: "validation_error" });
    sendMock.mockResolvedValueOnce({ data: null, error: { name: "internal_server_error", statusCode: 500, message: "x" } });
    expect(await deliverEmail(BASE)).toMatchObject({ status: "unknown" });
    sendMock.mockRejectedValueOnce(new Error("network"));
    expect(await deliverEmail(BASE)).toMatchObject({ status: "unknown", code: "SEND_THREW" });
  });

  test("logs never contain the recipient, link or content", async () => {
    sendMock.mockResolvedValueOnce({ data: { id: "msg-9" }, error: null });
    await deliverEmail(BASE);
    sendMock.mockResolvedValueOnce({ data: null, error: { name: "validation_error", statusCode: 422, message: `Invalid to eva@example.invalid ${URL_}` } });
    await deliverEmail(BASE);
    const logged = JSON.stringify([...vi.mocked(console.info).mock.calls, ...vi.mocked(console.error).mock.calls]);
    for (const secret of ["eva@example.invalid", "tok-123", "bewerberbogen", "Willkommen"]) {
      expect(logged.toLowerCase()).not.toContain(secret.toLowerCase());
    }
    expect(logged).toContain("msg-9");
  });
});
