import "server-only";
import { getResendClient } from "@/lib/email/client";
import { buildApplicantRecoveryEmail } from "@/lib/email/templates/applicant-recovery";
import { buildApplicantRecoveryUrl } from "@/lib/applicants/recovery-links";

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

// Matches the confirmed 30-minute recovery-token lifetime (Ticket
// 5.10.1's applicant_recovery_tokens.expires_at). Kept here as the
// single source of truth for what this email tells the applicant —
// the token's actual expiry is still enforced only by the database.
const RECOVERY_LINK_LIFETIME_MINUTES = 30;

export type SendApplicantRecoveryEmailInput = {
  recipientEmail: string;
  rawRecoveryToken: string;
};

export type SendApplicantRecoveryEmailResult =
  | { success: true; messageId: string | null }
  | { success: false; error: string };

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Sends the applicant recovery magic-link email via Resend.
 *
 * Does not create or consume any recovery-token database row — the
 * caller is responsible for generating rawRecoveryToken and persisting
 * only its hash (via create_applicant_recovery_token) before calling
 * this function. Never retries automatically.
 *
 * Never logs the recipient email, the raw token, or the built recovery
 * URL — every failure path logs only a fixed operation-name string plus
 * a safe error code, matching the project's established logging
 * convention (see e.g. lib/applicants/review-service.ts). Resend's own
 * error shape exposes a closed-enum `name` (RESEND_ERROR_CODE_KEY) —
 * that is logged; the free-text `error.message` is not, since nothing
 * guarantees it never echoes request details.
 */
export async function sendApplicantRecoveryEmail(
  input: SendApplicantRecoveryEmailInput,
): Promise<SendApplicantRecoveryEmailResult> {
  const recipientEmail = normalizeEmail(input.recipientEmail);

  if (!recipientEmail || !input.rawRecoveryToken) {
    console.error("Failed to send applicant recovery email", {
      code: "INVALID_INPUT",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const senderAddress = process.env.RECOVERY_EMAIL_FROM;
  if (!senderAddress) {
    console.error("Failed to send applicant recovery email", {
      code: "MISSING_SENDER_CONFIG",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  let recoveryUrl: string;
  try {
    recoveryUrl = buildApplicantRecoveryUrl(input.rawRecoveryToken);
  } catch {
    console.error("Failed to send applicant recovery email", {
      code: "INVALID_RECOVERY_URL_CONFIG",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const { subject, html, text } = buildApplicantRecoveryEmail({
    recoveryUrl,
    expiresInMinutes: RECOVERY_LINK_LIFETIME_MINUTES,
  });

  let resend;
  try {
    resend = getResendClient();
  } catch {
    console.error("Failed to send applicant recovery email", {
      code: "MISSING_API_KEY_CONFIG",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  // NOTE: the installed Resend SDK (6.18.0) does not expose a
  // per-message click/open tracking option — CreateEmailOptions has no
  // track/click_tracking/open_tracking field. Tracking is only
  // configurable at the sending *domain* level (Resend dashboard or the
  // Domains API), not per send() call. See the ticket report for this
  // limitation; it is not implemented here because there is nothing in
  // this SDK version to call.
  const { data, error } = await resend.emails.send({
    from: senderAddress,
    to: recipientEmail,
    subject,
    html,
    text,
  });

  if (error) {
    console.error("Failed to send applicant recovery email", {
      code: error.name,
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true, messageId: data?.id ?? null };
}
