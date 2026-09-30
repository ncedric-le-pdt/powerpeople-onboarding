import { beforeEach, describe, expect, test, vi } from "vitest";
import { sendDocumentRejectionNotification } from "@/lib/applicants/reminder-service";

vi.mock("server-only", () => ({}));

const { rpcMock, createTokenMock, sendEmailMock } = vi.hoisted(() => ({
  rpcMock: vi.fn(),
  createTokenMock: vi.fn(),
  sendEmailMock: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: rpcMock }) }));
vi.mock("@/lib/applicants/document-service", () => ({ loadApplicantDocumentsDraft: vi.fn() }));
vi.mock("@/lib/applicants/recovery-service", () => ({ createReminderRecoveryToken: createTokenMock }));
vi.mock("@/lib/applicants/recovery-links", () => ({
  buildApplicantRecoveryUrl: (rawToken: string) => `https://example.invalid/onboarding/recover/${rawToken}`,
}));
vi.mock("@/lib/email/send-document-reminder-emails", () => ({
  sendDocumentReminderEmail: vi.fn(),
  sendOfficeMissingDocumentsRequestEmail: vi.fn(),
  sendDocumentRejectionEmail: sendEmailMock,
}));

const INPUT = {
  reminderId: "44444444-4444-4444-4444-444444444444",
  applicantId: "11111111-1111-1111-1111-111111111111",
  recipientEmail: "applicant@example.test",
  documentType: "infection_protection_instruction",
  rejectionReason: "Bild ist unscharf",
};

function finalizeCalls() {
  return rpcMock.mock.calls.filter(([name]) => name === "finalize_document_rejection_notification");
}

beforeEach(() => {
  rpcMock.mockReset();
  rpcMock.mockResolvedValue({ data: [{ reminder_id: INPUT.reminderId }], error: null });
  createTokenMock.mockReset();
  createTokenMock.mockResolvedValue({ success: true, rawToken: "raw-token", recoveryTokenId: "tok-1" });
  sendEmailMock.mockReset();
  sendEmailMock.mockResolvedValue({ success: true, messageId: "m-1" });
});

describe("sendDocumentRejectionNotification", () => {
  test("mints one secure link, sends one email with the label and reason, and finalizes as sent with the token id", async () => {
    const outcome = await sendDocumentRejectionNotification(INPUT);

    expect(outcome).toBe("sent");
    expect(createTokenMock).toHaveBeenCalledTimes(1);
    expect(createTokenMock).toHaveBeenCalledWith(INPUT.applicantId);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const email = sendEmailMock.mock.calls[0][0];
    expect(email.recipientEmail).toBe("applicant@example.test");
    expect(email.resumeUrl).toBe("https://example.invalid/onboarding/recover/raw-token");
    expect(email.documentLabel).toBe("Infektionsschutzbelehrung");
    expect(email.rejectionReason).toBe("Bild ist unscharf");
    expect(email.idempotencyKey).toBe(`document-rejection/${INPUT.reminderId}/tok-1`);
    expect(finalizeCalls()).toEqual([
      [
        "finalize_document_rejection_notification",
        { p_reminder_id: INPUT.reminderId, p_status: "sent", p_recovery_token_id: "tok-1" },
      ],
    ]);
  });

  test("a Resend failure finalizes the row as failed (retryable) and does not throw", async () => {
    sendEmailMock.mockResolvedValue({ success: false, error: "boom" });

    await expect(sendDocumentRejectionNotification(INPUT)).resolves.toBe("failed");
    expect(finalizeCalls()).toEqual([
      [
        "finalize_document_rejection_notification",
        { p_reminder_id: INPUT.reminderId, p_status: "failed", p_recovery_token_id: null },
      ],
    ]);
  });

  test("a token-minting failure sends no email and finalizes the row as failed", async () => {
    createTokenMock.mockResolvedValue({ success: false });

    await expect(sendDocumentRejectionNotification(INPUT)).resolves.toBe("failed");
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(finalizeCalls()).toHaveLength(1);
    expect(finalizeCalls()[0][1]).toMatchObject({ p_status: "failed" });
  });

  test("an unexpected exception is contained: reported as failed, never thrown", async () => {
    sendEmailMock.mockRejectedValue(new Error("network down"));

    await expect(sendDocumentRejectionNotification(INPUT)).resolves.toBe("failed");
    expect(finalizeCalls()[0][1]).toMatchObject({ p_status: "failed" });
  });
});
