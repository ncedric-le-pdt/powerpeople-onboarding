import "server-only";
import { deliverEmail } from "@/lib/email/deliver";
import { buildZvooveInvitationEmail, type ZvooveInvitationEmailInput } from "@/lib/email/templates/zvoove-invitation";

export type SendZvooveInvitationEmailResult =
  | { success: true; messageId: string | null }
  /** `ambiguous`: the request threw, so the email may exist. The caller must not record a definite failure. */
  | { success: false; code: string; ambiguous?: boolean };

export type SendZvooveInvitationEmailInput = ZvooveInvitationEmailInput & {
  recipientEmail: string;
  /**
   * The provider idempotency key for this one send ATTEMPT — derived from a
   * durable, permanent attempt id (see lib/zvoove/invitation/processing-service.ts),
   * never from applicant_id alone: each attempt mints its own recovery token,
   * so its payload differs from any other attempt's. Required.
   */
  idempotencyKey: string;
};

/**
 * Sends the first, automatic Zvoove-invitation email. A self-contained
 * sender for a distinct business lifecycle; sender identity and delivery
 * mechanics come from deliverEmail. Never logs the recipient, the content
 * or the raw recovery token.
 */
export async function sendZvooveInvitationEmail(
  input: SendZvooveInvitationEmailInput,
): Promise<SendZvooveInvitationEmailResult> {
  const outcome = await deliverEmail({
    type: "zvoove_invitation",
    recipientEmail: input.recipientEmail,
    build: () =>
      buildZvooveInvitationEmail({
        invitationUrl: input.invitationUrl,
        expiresInDays: input.expiresInDays,
        firstName: input.firstName,
      }),
    operationName: "Failed to send Zvoove invitation email",
    automated: true,
    idempotencyKey: input.idempotencyKey,
  });
  return outcome.status === "accepted"
    ? { success: true, messageId: outcome.messageId }
    : {
        success: false,
        code: outcome.providerErrorName ?? outcome.code,
        ...(outcome.code === "SEND_THREW" ? { ambiguous: true } : {}),
      };
}
