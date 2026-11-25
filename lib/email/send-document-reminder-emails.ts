import "server-only";
import { getResendClient } from "@/lib/email/client";
import { classifyResendError } from "@/lib/email/resend-error-diagnostic";
import {
  buildDocumentReminderEmail,
  buildInfectionProtectionReminderEmail,
  type DocumentReminderEmailInput,
} from "@/lib/email/templates/document-reminder";
import {
  buildDocumentRejectionEmail,
  type DocumentRejectionEmailInput,
} from "@/lib/email/templates/document-rejection";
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
  /**
   * Passed through as Resend's own Idempotency-Key header when set —
   * defense-in-depth on top of the database's own claim/finalize state
   * machine (see the migration's section 5 header comment), for the
   * narrow window between a confirmed Resend send and this process
   * recording that outcome. Set for the automatic reminder
   * (see sendDocumentReminderEmail below) and the per-attempt rejection email — a manual "Nachreichung
   * anfordern" send is intentionally unlimited/repeatable, so it must
   * never carry a stable key that could cause Resend to silently
   * suppress a second, genuinely-intended send.
   */
  idempotencyKey?: string;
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

  const { data, error } = await resend.emails.send(
    {
      from: senderAddress,
      to: recipientEmail,
      subject: input.subject,
      html: input.html,
      text: input.text,
    },
    input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : undefined,
  );

  if (error) {
    // Safe fields only (code, statusCode, classification) — never the raw
    // provider message, which can echo the recipient or a link.
    console.error(input.operationName, classifyResendError(error));
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true, messageId: data?.id ?? null };
}

export type SendDocumentReminderEmailInput = DocumentReminderEmailInput & {
  recipientEmail: string;
  /**
   * A stable, per-applicant Resend idempotency key (never per-attempt —
   * see runAutomaticReminders' own call site for why). Required, not
   * optional, for this specific email type: every automatic-reminder
   * call site already has the applicant_id needed to build one, and
   * omitting it here would silently drop the one guarantee this
   * parameter exists to provide.
   */
  idempotencyKey: string;
};

/** Sends the first automatic reminder email (one day after submission). Does not touch applicant_document_reminders — the caller finalizes the claim only after this succeeds or fails (see reminder-service.ts). */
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
    idempotencyKey: input.idempotencyKey,
  });
}

/** Sends the second and final automatic reminder (Infektionsschutz document only). Same recording posture as sendDocumentReminderEmail. */
export async function sendInfectionProtectionReminderEmail(
  input: SendDocumentReminderEmailInput,
): Promise<SendReminderEmailResult> {
  const { subject, html, text } = buildInfectionProtectionReminderEmail({
    resumeUrl: input.resumeUrl,
    missingDocumentLabels: input.missingDocumentLabels,
  });

  return sendReminderEmail({
    recipientEmail: input.recipientEmail,
    subject,
    html,
    text,
    operationName: "Failed to send automatic infection protection reminder email",
    idempotencyKey: input.idempotencyKey,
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

export type SendDocumentRejectionEmailInput = DocumentRejectionEmailInput & {
  recipientEmail: string;
  /**
   * Stable per send attempt (reminder row + the recovery token minted for
   * that attempt), so Resend suppresses a duplicate of the *same* attempt
   * (e.g. a process retry after a lost response) while a deliberate Office
   * retry — which mints a new token — is a genuinely new send.
   */
  idempotencyKey: string;
};

/** Sends the email that follows an Office document rejection. Same recording posture as sendDocumentReminderEmail: the caller finalizes the claim. */
export async function sendDocumentRejectionEmail(input: SendDocumentRejectionEmailInput): Promise<SendReminderEmailResult> {
  const { subject, html, text } = buildDocumentRejectionEmail({
    resumeUrl: input.resumeUrl,
    documentLabel: input.documentLabel,
    rejectionReason: input.rejectionReason,
  });

  return sendReminderEmail({
    recipientEmail: input.recipientEmail,
    subject,
    html,
    text,
    operationName: "Failed to send document rejection email",
    idempotencyKey: input.idempotencyKey,
  });
}
