import "server-only";
import { getResendClient } from "@/lib/email/client";
import {
  buildDocumentReminderEmail,
  type DocumentReminderEmailInput,
} from "@/lib/email/templates/document-reminder";
import {
  buildOfficeMissingDocumentsRequestEmail,
  type OfficeMissingDocumentsRequestEmailInput,
} from "@/lib/email/templates/office-missing-documents-request";

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

export type SendReminderEmailResult =
  | { success: true; messageId: string | null }
  | { success: false; error: string };

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Shared low-level sender for both reminder email types — same Resend
 * call shape, same sender-config/API-key/error handling as
 * lib/email/send-applicant-recovery-email.ts, deliberately not imported
 * from there (that file is out of this ticket's scope, see
 * reminder-shared.ts's own header comment for the same reasoning
 * applied to templates). Reuses RECOVERY_EMAIL_FROM rather than
 * introducing a second "from address" env var — both are applicant-
 * facing onboarding emails from the same verified sending identity, and
 * the existing var's own .env.example documentation ("applicant
 * recovery emails") already covers this in spirit; nothing about the
 * sender address is reminder-specific.
 *
 * Never logs the recipient email or the built email content — only a
 * fixed operation-name string plus a safe error code, matching every
 * other email-sending function in this codebase.
 */
async function sendReminderEmail(input: {
  recipientEmail: string;
  subject: string;
  html: string;
  text: string;
  operationName: string;
}): Promise<SendReminderEmailResult> {
  const recipientEmail = normalizeEmail(input.recipientEmail);

  if (!recipientEmail) {
    console.error(input.operationName, { code: "INVALID_INPUT" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const senderAddress = process.env.RECOVERY_EMAIL_FROM;
  if (!senderAddress) {
    console.error(input.operationName, { code: "MISSING_SENDER_CONFIG" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  let resend;
  try {
    resend = getResendClient();
  } catch {
    console.error(input.operationName, { code: "MISSING_API_KEY_CONFIG" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const { data, error } = await resend.emails.send({
    from: senderAddress,
    to: recipientEmail,
    subject: input.subject,
    html: input.html,
    text: input.text,
  });

  if (error) {
    console.error(input.operationName, { code: error.name });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true, messageId: data?.id ?? null };
}

export type SendDocumentReminderEmailInput = DocumentReminderEmailInput & {
  recipientEmail: string;
};

/** Sends the automatic 48-hour reminder email. Does not touch applicant_document_reminders — the caller records history only after this succeeds. */
export async function sendDocumentReminderEmail(
  input: SendDocumentReminderEmailInput,
): Promise<SendReminderEmailResult> {
  const { subject, html, text } = buildDocumentReminderEmail({
    resumeUrl: input.resumeUrl,
    missingDocumentLabels: input.missingDocumentLabels,
  });

  return sendReminderEmail({
    recipientEmail: input.recipientEmail,
    subject,
    html,
    text,
    operationName: "Failed to send automatic document reminder email",
  });
}

export type SendOfficeMissingDocumentsRequestEmailInput = OfficeMissingDocumentsRequestEmailInput & {
  recipientEmail: string;
};

/** Sends the Office-triggered "Nachreichung anfordern" email. Same recording posture as sendDocumentReminderEmail. */
export async function sendOfficeMissingDocumentsRequestEmail(
  input: SendOfficeMissingDocumentsRequestEmailInput,
): Promise<SendReminderEmailResult> {
  const { subject, html, text } = buildOfficeMissingDocumentsRequestEmail({
    resumeUrl: input.resumeUrl,
    missingDocumentLabels: input.missingDocumentLabels,
  });

  return sendReminderEmail({
    recipientEmail: input.recipientEmail,
    subject,
    html,
    text,
    operationName: "Failed to send office missing-documents-request email",
  });
}
