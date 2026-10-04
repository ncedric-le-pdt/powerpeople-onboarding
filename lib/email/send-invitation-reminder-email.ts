import "server-only";
import { getResendClient } from "@/lib/email/client";
import { buildInvitationReminderEmail, type InvitationReminderEmailInput } from "@/lib/email/templates/invitation-reminder";

export type SendInvitationReminderEmailResult = { success: true } | { success: false; code: string };

export type SendInvitationReminderEmailInput = InvitationReminderEmailInput & {
  recipientEmail: string;
  /** Derived from the durable reminder row id, so a retried send of the same reminder cannot double-deliver. */
  idempotencyKey: string;
};

/**
 * Sends one manual Einladungs-Erinnerung. A self-contained low-level
 * sender like sendZvooveInvitationEmail — a distinct business flow, not
 * an import from the automatic reminder or invitation senders. Never
 * logs the recipient, the content or the link; failures are logged by a
 * fixed operation string plus a safe provider/config code only.
 */
export async function sendInvitationReminderEmail(
  input: SendInvitationReminderEmailInput,
): Promise<SendInvitationReminderEmailResult> {
  const recipientEmail = input.recipientEmail.trim().toLowerCase();
  if (!recipientEmail) {
    console.error("Failed to send invitation reminder email", { code: "INVALID_INPUT" });
    return { success: false, code: "INVALID_INPUT" };
  }

  const senderAddress = process.env.RECOVERY_EMAIL_FROM;
  if (!senderAddress) {
    console.error("Failed to send invitation reminder email", { code: "MISSING_SENDER_CONFIG" });
    return { success: false, code: "MISSING_SENDER_CONFIG" };
  }

  let resend;
  try {
    resend = getResendClient();
  } catch {
    console.error("Failed to send invitation reminder email", { code: "MISSING_API_KEY_CONFIG" });
    return { success: false, code: "MISSING_API_KEY_CONFIG" };
  }

  const { subject, html, text } = buildInvitationReminderEmail(input);

  try {
    const { error } = await resend.emails.send(
      { from: senderAddress, to: recipientEmail, subject, html, text },
      { idempotencyKey: input.idempotencyKey },
    );
    if (error) {
      console.error("Failed to send invitation reminder email", { code: error.name });
      return { success: false, code: error.name };
    }
  } catch {
    console.error("Failed to send invitation reminder email", { code: "SEND_EXCEPTION" });
    return { success: false, code: "SEND_EXCEPTION" };
  }

  return { success: true };
}
