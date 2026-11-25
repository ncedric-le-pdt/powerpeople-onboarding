import "server-only";
import { deliverEmail } from "@/lib/email/deliver";
import { buildInvitationReminderEmail, type InvitationReminderEmailInput } from "@/lib/email/templates/invitation-reminder";

export type SendInvitationReminderEmailResult = { success: true } | { success: false; code: string };

export type SendInvitationReminderEmailInput = InvitationReminderEmailInput & {
  recipientEmail: string;
  /** Derived from the durable reminder row id, so a retried send of the same reminder cannot double-deliver. */
  idempotencyKey: string;
};

/**
 * Sends one manual Einladungs-Erinnerung (triggered by Office staff).
 * Never logs the recipient, the content or the link.
 */
export async function sendInvitationReminderEmail(
  input: SendInvitationReminderEmailInput,
): Promise<SendInvitationReminderEmailResult> {
  const outcome = await deliverEmail({
    type: "invitation_reminder",
    recipientEmail: input.recipientEmail,
    build: () => buildInvitationReminderEmail(input),
    operationName: "Failed to send invitation reminder email",
    automated: false,
    idempotencyKey: input.idempotencyKey,
  });
  return outcome.status === "accepted" ? { success: true } : { success: false, code: outcome.providerErrorName ?? (outcome.code === "SEND_THREW" ? "SEND_EXCEPTION" : outcome.code) };
}
