import "server-only";
import { deliverEmail } from "@/lib/email/deliver";
import { buildApplicantRecoveryEmail } from "@/lib/email/templates/applicant-recovery";
import { buildApplicantRecoveryUrl } from "@/lib/applicants/recovery-links";

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

// Matches the confirmed 30-minute recovery-token lifetime
// (applicant_recovery_tokens.expires_at). Single source of truth for what
// this email tells the applicant — the token's actual expiry is enforced only
// by the database.
const RECOVERY_LINK_LIFETIME_MINUTES = 30;

export type SendApplicantRecoveryEmailInput = {
  recipientEmail: string;
  rawRecoveryToken: string;
};

export type SendApplicantRecoveryEmailResult =
  | { success: true; messageId: string | null }
  | { success: false; error: string };

/**
 * Sends the applicant recovery magic-link email.
 *
 * Does not create or consume any recovery-token row — the caller generates
 * rawRecoveryToken and persists only its hash before calling this. Never
 * retries automatically. Never logs the recipient, the raw token or the
 * built URL (deliverEmail logs a fixed operation string plus a safe code).
 *
 * The provider SDK exposes no per-message click/open tracking option;
 * tracking is only configurable at the sending-domain level in the
 * provider dashboard (see docs/email-deliverability.md).
 */
export async function sendApplicantRecoveryEmail(
  input: SendApplicantRecoveryEmailInput,
): Promise<SendApplicantRecoveryEmailResult> {
  if (!input.rawRecoveryToken) {
    console.error("Failed to send applicant recovery email", { code: "INVALID_INPUT" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  let recoveryUrl: string;
  try {
    recoveryUrl = buildApplicantRecoveryUrl(input.rawRecoveryToken);
  } catch {
    console.error("Failed to send applicant recovery email", { code: "INVALID_RECOVERY_URL_CONFIG" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const outcome = await deliverEmail({
    type: "applicant_recovery",
    recipientEmail: input.recipientEmail,
    build: () => buildApplicantRecoveryEmail({ recoveryUrl, expiresInMinutes: RECOVERY_LINK_LIFETIME_MINUTES }),
    operationName: "Failed to send applicant recovery email",
    automated: false,
  });
  return outcome.status === "accepted"
    ? { success: true, messageId: outcome.messageId }
    : { success: false, error: GENERIC_ERROR_MESSAGE };
}
