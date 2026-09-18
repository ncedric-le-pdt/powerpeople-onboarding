import "server-only";
import { getResendClient } from "@/lib/email/client";
import { buildZvooveInvitationEmail, type ZvooveInvitationEmailInput } from "@/lib/email/templates/zvoove-invitation";

export type SendZvooveInvitationEmailResult =
  | { success: true; messageId: string | null }
  | { success: false; code: string };

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export type SendZvooveInvitationEmailInput = ZvooveInvitationEmailInput & {
  recipientEmail: string;
  /**
   * The Resend idempotency key for this one send ATTEMPT — the caller
   * must derive this from a durable, permanent attempt id (see
   * lib/zvoove/invitation/processing-service.ts), never from
   * applicant_id alone. Each attempt mints its own recovery token (see
   * the migration's own header comment), so each attempt's email
   * payload genuinely differs from any other attempt's — this key must
   * therefore never be reused across two attempts. Required, not
   * optional: every call site already has a durable attempt id, and
   * omitting it here would silently drop the one guarantee this
   * parameter exists to provide.
   */
  idempotencyKey: string;
};

/**
 * Sends the first, automatic Zvoove-invitation email. Deliberately a
 * self-contained low-level sender, not a shared import from
 * lib/email/send-document-reminder-emails.ts — same "not imported from
 * there" reasoning that file's own header comment already applies to
 * lib/email/send-applicant-recovery-email.ts: this is a distinct
 * business lifecycle, kept independently editable.
 *
 * Never logs the recipient email, the built email content, or the raw
 * recovery token — only a fixed operation-name string plus a safe
 * provider/config error code, matching every other email-sending
 * function in this codebase. Reuses RECOVERY_EMAIL_FROM — this is still
 * an applicant-facing onboarding email from the same verified sending
 * identity, nothing about the sender address is invitation-specific.
 */
export async function sendZvooveInvitationEmail(
  input: SendZvooveInvitationEmailInput,
): Promise<SendZvooveInvitationEmailResult> {
  const recipientEmail = normalizeEmail(input.recipientEmail);

  if (!recipientEmail) {
    console.error("Failed to send Zvoove invitation email", { code: "INVALID_INPUT" });
    return { success: false, code: "INVALID_INPUT" };
  }

  const senderAddress = process.env.RECOVERY_EMAIL_FROM;
  if (!senderAddress) {
    console.error("Failed to send Zvoove invitation email", { code: "MISSING_SENDER_CONFIG" });
    return { success: false, code: "MISSING_SENDER_CONFIG" };
  }

  let resend;
  try {
    resend = getResendClient();
  } catch {
    console.error("Failed to send Zvoove invitation email", { code: "MISSING_API_KEY_CONFIG" });
    return { success: false, code: "MISSING_API_KEY_CONFIG" };
  }

  const { subject, html, text } = buildZvooveInvitationEmail({
    invitationUrl: input.invitationUrl,
    expiresInDays: input.expiresInDays,
    firstName: input.firstName,
  });

  const { data, error } = await resend.emails.send(
    {
      from: senderAddress,
      to: recipientEmail,
      subject,
      html,
      text,
    },
    { idempotencyKey: input.idempotencyKey },
  );

  if (error) {
    console.error("Failed to send Zvoove invitation email", { code: error.name });
    return { success: false, code: error.name };
  }

  return { success: true, messageId: data?.id ?? null };
}
