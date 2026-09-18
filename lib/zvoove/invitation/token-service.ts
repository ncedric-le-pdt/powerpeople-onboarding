import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { generateResumeToken, hashResumeToken } from "@/lib/applicants/tokens";
import { buildApplicantRecoveryUrl } from "@/lib/applicants/recovery-links";

// 3 days: the business rule ("link expires 3 days after sent if never
// opened"), implemented as mint-time + 3 days, immediately before the
// send attempt — the same pragmatic approximation
// REMINDER_RECOVERY_TOKEN_LIFETIME_DAYS already uses in
// lib/applicants/recovery-service.ts (mint, then send — never the
// reverse). Never rewritten after the fact: each attempt's expiry is
// fixed at that attempt's own mint time and is never touched again,
// regardless of whether this process later crashes before recording the
// outcome — see the migration's own header comment for why that
// property matters here specifically (an earlier attempt's still-valid
// token must never be silently altered by a later one).
const ZVOOVE_INVITATION_TOKEN_LIFETIME_DAYS = 3;

export const ZVOOVE_INVITATION_EXPIRES_IN_DAYS = ZVOOVE_INVITATION_TOKEN_LIFETIME_DAYS;

export type CreateZvooveInvitationAttemptResult =
  | { success: true; attemptId: string; recoveryTokenId: string; invitationUrl: string }
  | { success: false };

/**
 * Mints a fresh raw token/hash and calls create_zvoove_invitation_attempt,
 * which atomically (and fenced against `claimToken`) creates one
 * applicant_invitation_attempts row and one applicant_recovery_tokens
 * row together — without invalidating any prior unconsumed invitation
 * token for this applicant (see the migration's own header comment,
 * point 2, for why that's deliberate).
 *
 * The raw token exists only in this function's local scope: it is
 * hashed before the RPC call, used to build `invitationUrl` after the
 * RPC call succeeds, and then goes out of scope — never returned,
 * logged, or persisted anywhere itself. Once this function returns (or
 * throws, or the process crashes), the raw value is gone forever; a
 * later retry always mints an entirely new one, exactly like every
 * other token-issuing function in this codebase.
 */
export async function createZvooveInvitationAttempt(
  invitationId: string,
  claimToken: string,
): Promise<CreateZvooveInvitationAttemptResult> {
  const supabase = createAdminClient();

  const rawToken = generateResumeToken();
  const tokenHash = hashResumeToken(rawToken);
  const expiresAt = new Date(
    Date.now() + ZVOOVE_INVITATION_TOKEN_LIFETIME_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();

  const { data, error } = await supabase.rpc("create_zvoove_invitation_attempt", {
    p_invitation_id: invitationId,
    p_claim_token: claimToken,
    p_token_hash: tokenHash,
    p_expires_at: expiresAt,
  });

  if (error) {
    console.error("create_zvoove_invitation_attempt_failed", { code: error.code ?? "UNKNOWN" });
    return { success: false };
  }

  const result = (data as { attempt_id: string; recovery_token_id: string }[] | null)?.[0];
  if (!result) {
    console.error("create_zvoove_invitation_attempt_empty_result", {});
    return { success: false };
  }

  let invitationUrl: string;
  try {
    invitationUrl = buildApplicantRecoveryUrl(rawToken);
  } catch {
    console.error("create_zvoove_invitation_attempt_url_build_failed", { code: "INVALID_URL_CONFIG" });
    return { success: false };
  }

  return {
    success: true,
    attemptId: result.attempt_id,
    recoveryTokenId: result.recovery_token_id,
    invitationUrl,
  };
}
