import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { generateResumeToken, hashResumeToken } from "@/lib/applicants/tokens";
import { sendApplicantRecoveryEmail } from "@/lib/email/send-applicant-recovery-email";

// 30-minute confirmed lifetime (Ticket 5.10.1's applicant_recovery_tokens
// schema and its own +31-minute tolerance check both assume this exact
// value) — one named constant, not repeated as a literal below.
const RECOVERY_TOKEN_LIFETIME_MINUTES = 30;

// Structurally neutral by type, not just by convention: this type has no
// success:false variant at all, so nothing about "did the email exist"
// or "did sending fail" can ever be expressed in what this function
// returns — the compiler itself prevents a future caller from
// accidentally branching on applicant existence.
export type RequestApplicantRecoveryResult = {
  success: true;
};

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Requests an applicant-recovery magic link for the given (not yet
 * normalized) email. Always returns {success:true} — whether the email
 * matched an eligible applicant, whether the database write succeeded,
 * or whether the email actually sent are all swallowed here and logged
 * safely instead, never surfaced to the caller. The Server Action layer
 * is responsible for input shape validation before calling this;
 * this function trusts its caller on that (same division of
 * responsibility as every other onboarding service in this project).
 */
export async function requestApplicantRecovery(
  email: string,
): Promise<RequestApplicantRecoveryResult> {
  const normalizedEmail = normalizeEmail(email);
  const supabase = createAdminClient();

  // Never logged, never persisted anywhere but the RPC call below (which
  // stores only the hash) and the email itself.
  const rawToken = generateResumeToken();
  const tokenHash = hashResumeToken(rawToken);
  const expiresAt = new Date(
    Date.now() + RECOVERY_TOKEN_LIFETIME_MINUTES * 60 * 1000,
  ).toISOString();

  const { data, error } = await supabase.rpc("create_applicant_recovery_token", {
    p_normalized_email: normalizedEmail,
    p_token_hash: tokenHash,
    p_expires_at: expiresAt,
  });

  if (error) {
    console.error("Failed to create applicant recovery token", {
      code: error.code ?? "UNKNOWN",
    });
    return { success: true };
  }

  const result = data?.[0];
  if (!result?.eligible) {
    // No such email, or found but somehow ineligible — identical outward
    // behavior either way: no email sent, no distinguishing signal.
    return { success: true };
  }

  // sendApplicantRecoveryEmail already logs its own failure safely (see
  // lib/email/send-applicant-recovery-email.ts) — no second log here.
  // The recovery-token row is deliberately left in place either way: a
  // send failure doesn't consume or delete it, so a future retry/resend
  // ticket has something to act on.
  await sendApplicantRecoveryEmail({
    recipientEmail: normalizedEmail,
    rawRecoveryToken: rawToken,
  });

  return { success: true };
}
