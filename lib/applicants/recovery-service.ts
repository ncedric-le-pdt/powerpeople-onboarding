import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  generateResumeToken,
  generateResumeTokenId,
  hashResumeToken,
} from "@/lib/applicants/tokens";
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

// ---------------------------------------------------------------------
// Recovery consumption
// ---------------------------------------------------------------------
// Deliberately a separate function, not a modification of
// requestApplicantRecovery above — a different flow (raw token in, new
// resume session out) with its own input/output shape.

// Structurally neutral by type, same reasoning as
// RequestApplicantRecoveryResult above: `success: false` carries no
// further detail, so nothing about *why* consumption failed (not found,
// expired, already consumed, malformed) can ever be expressed in what
// this function returns — the caller physically cannot branch on the
// reason, only on success/failure.
export type ConsumeApplicantRecoveryResult =
  | {
      success: true;
      resumeTokenId: string;
      resumeToken: string;
      status: string;
      currentStep: number;
      redirectTarget: string | null;
    }
  | { success: false };

/**
 * Consumes a raw applicant-recovery token via the
 * consume_applicant_recovery_token RPC, which atomically validates the
 * token (unconsumed, unexpired) and rotates the applicant's normal
 * resume_token_id/resume_token_hash in one call — this function only
 * generates the new raw resume token/id and hashes both values before
 * calling it, exactly mirroring createApplicantSession's own division of
 * responsibility for the primary /start flow. The raw new resume token
 * exists only in this function's return value (consumed by the caller
 * to set the ordinary pp_onboarding_v1 HttpOnly cookie); the raw
 * consumed recovery token is never logged.
 */
export async function consumeApplicantRecovery(
  rawToken: string,
): Promise<ConsumeApplicantRecoveryResult> {
  const supabase = createAdminClient();

  const tokenHash = hashResumeToken(rawToken);
  const newResumeToken = generateResumeToken();
  const newResumeTokenId = generateResumeTokenId();
  const newResumeTokenHash = hashResumeToken(newResumeToken);

  const { data, error } = await supabase.rpc("consume_applicant_recovery_token", {
    p_token_hash: tokenHash,
    p_new_resume_token_id: newResumeTokenId,
    p_new_resume_token_hash: newResumeTokenHash,
  });

  if (error) {
    // Covers "not found", "expired", and "already consumed" alike (the
    // RPC's single guarded UPDATE never distinguishes them) as well as
    // any genuine database failure — logged only by code, never the full
    // error object, same as every other RPC caller in this project.
    console.error("Failed to consume applicant recovery token, code:", error.code);
    return { success: false };
  }

  const result = data?.[0];
  if (!result) {
    return { success: false };
  }

  return {
    success: true,
    resumeTokenId: newResumeTokenId,
    resumeToken: newResumeToken,
    status: result.status,
    currentStep: result.current_step,
    redirectTarget: result.redirect_target,
  };
}

// ---------------------------------------------------------------------
// Reminder-issued recovery tokens
// ---------------------------------------------------------------------
// Deliberately a separate function from requestApplicantRecovery above,
// same reasoning as consumeApplicantRecovery's own separation: a
// different flow (known applicant_id in, raw token out — no email
// lookup, since the caller here is the reminder workflow itself, which
// already knows exactly which applicant it's reminding) with its own
// input/output shape. Both still write into the same
// applicant_recovery_tokens table and are read back through the exact
// same consumeApplicantRecovery/route.ts above — this is a second entry
// point into one resume mechanism, not a second mechanism.

// 3 days: long enough that an applicant who doesn't open the email
// immediately still has a realistic window to act on it (unlike the
// 30-minute self-service "I lost my link" token, which is answering a
// completely different, immediate request). A fresh reminder — automatic
// or manual — always issues a fresh token anyway, so this is not "how
// long until the applicant is locked out", only "how stale can one
// specific email's link get before a new one would be needed".
const REMINDER_RECOVERY_TOKEN_LIFETIME_DAYS = 3;

export type CreateReminderRecoveryTokenResult =
  | { success: true; rawToken: string; recoveryTokenId: string }
  | { success: false };

/**
 * Issues a fresh recovery token directly for a known applicant_id, via
 * create_applicant_reminder_recovery_token. Same invalidate-prior-token
 * behavior as the email-based path (only one unconsumed token per
 * applicant at a time, regardless of how it was issued) — calling this
 * while a self-service or earlier reminder token is still unconsumed
 * silently supersedes it, which is correct: only the newest link should
 * work.
 */
export async function createReminderRecoveryToken(
  applicantId: string,
): Promise<CreateReminderRecoveryTokenResult> {
  const supabase = createAdminClient();

  const rawToken = generateResumeToken();
  const tokenHash = hashResumeToken(rawToken);
  const expiresAt = new Date(
    Date.now() + REMINDER_RECOVERY_TOKEN_LIFETIME_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();

  const { data, error } = await supabase.rpc("create_applicant_reminder_recovery_token", {
    p_applicant_id: applicantId,
    p_token_hash: tokenHash,
    p_expires_at: expiresAt,
  });

  if (error) {
    console.error("Failed to create applicant reminder recovery token", {
      code: error.code ?? "UNKNOWN",
    });
    return { success: false };
  }

  const result = data?.[0];
  if (!result?.recovery_token_id) {
    console.error("Failed to create applicant reminder recovery token", {
      code: "UNEXPECTED_RESPONSE_SHAPE",
    });
    return { success: false };
  }

  return { success: true, rawToken, recoveryTokenId: result.recovery_token_id };
}
