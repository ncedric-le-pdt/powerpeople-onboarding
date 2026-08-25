import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { generateResumeToken, hashResumeToken } from "@/lib/applicants/tokens";

// See this ticket's final report for the full explanation: applicant
// recovery email is sent via Resend (lib/email/send-applicant-recovery-email.ts),
// a real external HTTPS API — never through Supabase Auth's local SMTP
// relay, so local Mailpit cannot capture it (Mailpit only intercepts
// GoTrue/Auth email traffic). requestApplicantRecovery() also never
// returns the raw token to its caller by design (the neutral-response
// type has no field for it), and the database only ever stores its
// SHA-256 hash — so there is no legitimate way to recover a raw token
// after the fact from the real UI/action layer, by design.
//
// This helper mints a token exactly the way the production code does —
// same generateResumeToken()/hashResumeToken() functions, same
// create_applicant_recovery_token RPC — the only difference is that it
// captures the raw value at generation time instead of emailing it,
// which is architecturally the only way to obtain one for browser-level
// E2E testing of magic-link consumption without a real email provider.
// Matches this ticket's own explicitly pre-authorized fallback ("a
// test-only helper that reads the local recovery-token row..."), with
// this one adaptation: the raw token must be captured at creation, not
// reconstructed from storage, since storage never holds it.

export type MintedRecoveryToken = {
  rawToken: string;
  eligible: boolean;
  recoveryTokenId: string | null;
};

export async function mintRecoveryToken(
  client: SupabaseClient,
  normalizedEmail: string,
  expiresInMinutes = 30,
): Promise<MintedRecoveryToken> {
  const rawToken = generateResumeToken();
  const tokenHash = hashResumeToken(rawToken);
  const expiresAt = new Date(Date.now() + expiresInMinutes * 60 * 1000).toISOString();

  const { data, error } = await client.rpc("create_applicant_recovery_token", {
    p_normalized_email: normalizedEmail.toLowerCase(),
    p_token_hash: tokenHash,
    p_expires_at: expiresAt,
  });

  if (error) {
    throw new Error(`Failed to mint recovery token, code: ${error.code ?? "UNKNOWN"}`);
  }

  const row = data?.[0] as { eligible: boolean; recovery_token_id: string | null } | undefined;

  return {
    rawToken,
    eligible: row?.eligible ?? false,
    recoveryTokenId: row?.recovery_token_id ?? null,
  };
}

/** Never logs the raw token — only ever returns the path, which is safe to print. */
export function recoveryUrlPath(rawToken: string): string {
  return `/onboarding/recover/${encodeURIComponent(rawToken)}`;
}

// Same rationale as mintRecoveryToken above, adapted for the reminder
// workflow's own token RPC (create_applicant_reminder_recovery_token),
// which is issued by applicant_id rather than email and always carries
// redirect_target='documents'. This is the only legitimate way to
// obtain a raw reminder-recovery token for E2E browser-level testing,
// since the real production paths (runAutomaticReminders,
// sendOfficeMissingDocumentsRequest) only ever email it via Resend,
// which is unconfigured in this test environment.
export async function mintReminderRecoveryToken(
  client: SupabaseClient,
  applicantId: string,
  expiresInDays = 3,
): Promise<{ rawToken: string; recoveryTokenId: string }> {
  const rawToken = generateResumeToken();
  const tokenHash = hashResumeToken(rawToken);
  const expiresAt = new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000).toISOString();

  const { data, error } = await client.rpc("create_applicant_reminder_recovery_token", {
    p_applicant_id: applicantId,
    p_token_hash: tokenHash,
    p_expires_at: expiresAt,
  });

  if (error) {
    throw new Error(`Failed to mint reminder recovery token, code: ${error.code ?? "UNKNOWN"}`);
  }

  const row = data?.[0] as { recovery_token_id: string } | undefined;
  if (!row) {
    throw new Error("Failed to mint reminder recovery token: no row returned");
  }

  return { rawToken, recoveryTokenId: row.recovery_token_id };
}

/**
 * Backdates a minted token's created_at/expires_at so it reads as
 * already-expired, while still satisfying the
 * applicant_recovery_tokens_expires_after_created CHECK constraint
 * (expires_at must remain after created_at) — mirrors
 * tests/integration/database/recovery.test.ts's own established
 * pattern for this exact scenario.
 */
export async function expireRecoveryToken(dbPool: Pool, recoveryTokenId: string): Promise<void> {
  await dbPool.query(
    `update public.applicant_recovery_tokens
     set created_at = now() - interval '2 hours', expires_at = now() - interval '90 minutes'
     where id = $1`,
    [recoveryTokenId],
  );
}
