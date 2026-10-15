import "server-only";
import { getResendClient } from "@/lib/email/client";
import { classifyResendError } from "@/lib/email/resend-error-diagnostic";
import {
  buildBelehrungInvitationEmail,
  type BelehrungInvitationEmailInput,
} from "@/lib/email/templates/belehrung-invitation";

/**
 * Three-way delivery result — the caller must never collapse it to a
 * boolean:
 *   accepted  the provider accepted the email (confirmed).
 *   rejected  nothing was sent: configuration problem, or the provider
 *             answered with a client error (4xx).
 *   unknown   the outcome cannot be known: the request threw (network,
 *             timeout) or the provider answered 5xx / a concurrent-
 *             idempotency conflict. The email may or may not exist.
 *             Never retried automatically.
 */
export type SendBelehrungInvitationEmailResult =
  | { status: "accepted"; messageId: string | null }
  | { status: "rejected"; code: string }
  | { status: "unknown"; code: string };

export type SendBelehrungInvitationEmailInput = BelehrungInvitationEmailInput & {
  recipientEmail: string;
  /** Resend idempotency key: derived from the durable send id, one per attempt. */
  idempotencyKey: string;
};

const OPERATION = "Failed to send Belehrung invitation email";

/**
 * Logs only a fixed operation string and a provider/config code — never
 * the recipient, the content or the link/token.
 */
export async function sendBelehrungInvitationEmail(
  input: SendBelehrungInvitationEmailInput,
): Promise<SendBelehrungInvitationEmailResult> {
  const recipientEmail = input.recipientEmail.trim().toLowerCase();
  if (!recipientEmail) {
    console.error(OPERATION, { code: "INVALID_INPUT" });
    return { status: "rejected", code: "INVALID_INPUT" };
  }

  const senderAddress = process.env.RECOVERY_EMAIL_FROM;
  if (!senderAddress) {
    console.error(OPERATION, { code: "MISSING_SENDER_CONFIG" });
    return { status: "rejected", code: "MISSING_SENDER_CONFIG" };
  }

  let resend;
  try {
    resend = getResendClient();
  } catch {
    console.error(OPERATION, { code: "MISSING_API_KEY_CONFIG" });
    return { status: "rejected", code: "MISSING_API_KEY_CONFIG" };
  }

  const { subject, html, text } = buildBelehrungInvitationEmail(input);

  try {
    const { data, error } = await resend.emails.send(
      { from: senderAddress, to: recipientEmail, subject, html, text },
      { idempotencyKey: input.idempotencyKey },
    );

    if (error) {
      const diagnostic = classifyResendError(error);
      console.error(OPERATION, { code: diagnostic.code, classification: diagnostic.classification });
      const uncertain =
        diagnostic.classification === "provider_internal" ||
        diagnostic.classification === "idempotency" ||
        (diagnostic.statusCode !== null && diagnostic.statusCode >= 500);
      return { status: uncertain ? "unknown" : "rejected", code: diagnostic.code };
    }

    return { status: "accepted", messageId: data?.id ?? null };
  } catch {
    console.error(OPERATION, { code: "SEND_THREW" });
    return { status: "unknown", code: "SEND_THREW" };
  }
}
