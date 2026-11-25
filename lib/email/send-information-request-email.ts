import "server-only";
import { deliverEmail } from "@/lib/email/deliver";
import { buildInformationRequestEmail, type InformationRequestEmailInput } from "@/lib/email/templates/information-request";

/**
 * Three-way delivery result — the caller must never collapse it to a boolean:
 *   accepted  the provider accepted the email (not proof of delivery).
 *   rejected  nothing was sent: configuration problem, or a provider client error (4xx).
 *   unknown   the outcome cannot be known: the request threw or the provider
 *             answered 5xx / a concurrent-idempotency conflict.
 */
export type SendInformationRequestEmailResult =
  | { status: "accepted"; messageId: string | null }
  | { status: "rejected"; code: string }
  | { status: "unknown"; code: string };

export type SendInformationRequestEmailInput = InformationRequestEmailInput & {
  recipientEmail: string;
  /** Provider idempotency key, derived from the durable delivery id: one per attempt. */
  idempotencyKey: string;
};

/** Logs only a fixed operation string and a provider/config code — never the recipient, the message or the link/token. */
export async function sendInformationRequestEmail(
  input: SendInformationRequestEmailInput,
): Promise<SendInformationRequestEmailResult> {
  const outcome = await deliverEmail({
    type: "information_request",
    recipientEmail: input.recipientEmail,
    build: () => buildInformationRequestEmail(input),
    operationName: "Failed to send information request email",
    automated: false,
    idempotencyKey: input.idempotencyKey,
  });
  return outcome.status === "accepted"
    ? { status: "accepted", messageId: outcome.messageId }
    : { status: outcome.status, code: outcome.code };
}
