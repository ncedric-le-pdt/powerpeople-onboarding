import "server-only";
import { deliverEmail } from "@/lib/email/deliver";
import {
  buildBelehrungInvitationEmail,
  type BelehrungInvitationEmailInput,
} from "@/lib/email/templates/belehrung-invitation";

/**
 * Three-way delivery result — the caller must never collapse it to a boolean:
 *   accepted  the provider accepted the email (not proof of delivery).
 *   rejected  nothing was sent: configuration problem, or a provider client error (4xx).
 *   unknown   the outcome cannot be known: the request threw or the provider
 *             answered 5xx / a concurrent-idempotency conflict. The email may
 *             or may not exist. Never retried automatically.
 */
export type SendBelehrungInvitationEmailResult =
  | { status: "accepted"; messageId: string | null }
  | { status: "rejected"; code: string }
  | { status: "unknown"; code: string };

export type SendBelehrungInvitationEmailInput = BelehrungInvitationEmailInput & {
  recipientEmail: string;
  /** Provider idempotency key: derived from the durable send id, one per attempt. */
  idempotencyKey: string;
};

/** Logs only a fixed operation string and a provider/config code — never the recipient, the content or the link/token. */
export async function sendBelehrungInvitationEmail(
  input: SendBelehrungInvitationEmailInput,
): Promise<SendBelehrungInvitationEmailResult> {
  const outcome = await deliverEmail({
    type: "belehrung_invitation",
    recipientEmail: input.recipientEmail,
    build: () => buildBelehrungInvitationEmail(input),
    operationName: "Failed to send Belehrung invitation email",
    automated: input.kind === "reminder",
    idempotencyKey: input.idempotencyKey,
  });
  return outcome.status === "accepted"
    ? { status: "accepted", messageId: outcome.messageId }
    : { status: outcome.status, code: outcome.code };
}
