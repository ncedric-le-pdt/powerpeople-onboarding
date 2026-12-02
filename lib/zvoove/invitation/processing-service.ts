import "server-only";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { reconcileZvooveInvitations } from "./reconciliation-service";
import { createZvooveInvitationAttempt, ZVOOVE_INVITATION_EXPIRES_IN_DAYS } from "./token-service";
import { sendZvooveInvitationEmail } from "@/lib/email/send-zvoove-invitation-email";

// Same email-format bar as lib/zvoove/inbound/import-validation.ts's own
// zvooveImportFieldsSchema — T5 already validates email before import,
// so this is pure defense-in-depth against a data-corruption/backfill
// edge case, never an expected path.
const emailSchema = z.string().min(1).email();

type ClaimedInvitationRow = {
  id: string;
  applicant_id: string;
  claim_token: string;
};

type RecipientRow = { email: string; first_name: string | null };

export type ProcessInvitationOutcome =
  | { outcome: "not_claimable" }
  | { outcome: "blocked_data" }
  | { outcome: "attempt_creation_failed" }
  | { outcome: "stale_ownership_lost" }
  | { outcome: "unexpected_verification_result" }
  | { outcome: "applicant_no_longer_eligible" }
  | { outcome: "sent" }
  | { outcome: "send_outcome_unknown" }
  | { outcome: "failed"; errorCode: string };

/**
 * Claims and processes one durable invitation work item:
 *   claim -> look up recipient (email/first name) -> validate email ->
 *   create attempt + mint token -> pre-send ownership + lifecycle check
 *   -> send -> finalize.
 *
 * Never throws on an ordinary failure — every branch either finalizes
 * the claimed row into a durable, retryable/blocked status, or
 * deliberately does nothing and lets the durable claim/staleness state
 * resolve itself. "attempt_creation_failed", "stale_ownership_lost", and
 * "unexpected_verification_result" are all the latter (nothing here is
 * confidently this worker's own problem to resolve, so nothing here is
 * ever finalized — see each branch below for exactly why);
 * "applicant_no_longer_eligible" is the former — this worker genuinely,
 * positively owns the row and must finalize it itself, since
 * claim_zvoove_invitation's own applicant-status requirement means no
 * other worker will ever be able to reclaim it once released here.
 */
export async function processZvooveInvitation(invitationId: string): Promise<ProcessInvitationOutcome> {
  const supabase = createAdminClient();

  const { data: claimRows, error: claimError } = await supabase.rpc("claim_zvoove_invitation", {
    p_id: invitationId,
  });

  if (claimError) {
    console.error("claim_zvoove_invitation_failed", { code: claimError.code ?? "UNKNOWN" });
    return { outcome: "not_claimable" };
  }

  const claimed = (claimRows as ClaimedInvitationRow[] | null)?.[0];
  if (!claimed) {
    return { outcome: "not_claimable" };
  }

  const { data: recipientRows, error: recipientError } = await supabase.rpc("zvoove_invitation_recipient", {
    p_invitation_id: claimed.id,
    p_claim_token: claimed.claim_token,
  });

  if (recipientError) {
    console.error("zvoove_invitation_recipient_failed", { code: recipientError.code ?? "UNKNOWN" });
    const blocked = await finalizeBlocked(supabase, claimed.id, claimed.claim_token, "recipient_lookup_failed");
    return blocked ? { outcome: "blocked_data" } : { outcome: "not_claimable" };
  }

  const recipient = (recipientRows as RecipientRow[] | null)?.[0];
  const emailCheck = recipient ? emailSchema.safeParse(recipient.email) : null;

  if (!recipient || !emailCheck?.success) {
    // A genuine data problem, never auto-retried — see
    // finalize_zvoove_invitation_blocked's own header comment. The
    // invalid value itself is never included in the error code/log.
    const blocked = await finalizeBlocked(supabase, claimed.id, claimed.claim_token, "invalid_applicant_email");
    return blocked ? { outcome: "blocked_data" } : { outcome: "not_claimable" };
  }

  const attempt = await createZvooveInvitationAttempt(claimed.id, claimed.claim_token);
  if (!attempt.success) {
    // Nothing to finalize: create_zvoove_invitation_attempt's own
    // transaction rolled back on any failure, leaving the claim exactly
    // as it was beforehand — either genuinely still ours (a transient DB
    // error, safe to retry within the same claim on a later pass before
    // it goes stale) or already lost to another worker (a fencing
    // rejection — the exact "not mine to send" case that must never be
    // force-finalized). Doing nothing here and letting the durable
    // claim/staleness state resolve itself is the only outcome that
    // cannot mis-finalize someone else's work.
    return { outcome: "attempt_creation_failed" };
  }

  // Required pre-send ownership + lifecycle check (ownership added
  // during T6 architecture review; the eligible column added by the
  // invitation-lifecycle-eligibility ticket): verifies, as late as
  // possible before the external call, both that this exact claim still
  // owns this exact invitation/attempt AND that the applicant is still
  // in_progress. These are deliberately two independent questions with
  // two independent failure branches below — collapsing them into one
  // boolean would conflate "not mine to send" (another worker's problem
  // to resolve) with "mine, but must never be sent" (this worker's own
  // responsibility to finalize) — see the RPC's own header comment.
  //
  // The ownership half narrows — it cannot fully close — the
  // microscopic race between this check and the network request
  // actually leaving the process; its purpose is specifically to catch
  // a worker that stalled long enough for another worker to reclaim the
  // invitation and complete its own send, then woke up much later and
  // would otherwise have sent anyway despite no longer owning the work.
  const { data: ownershipRows, error: ownershipError } = await supabase.rpc(
    "verify_zvoove_invitation_attempt_ownership",
    { p_invitation_id: claimed.id, p_claim_token: claimed.claim_token, p_attempt_id: attempt.attemptId },
  );

  if (ownershipError) {
    console.error("verify_zvoove_invitation_attempt_ownership_failed", { code: ownershipError.code ?? "UNKNOWN" });
    // Ownership already lost — never call Resend, never finalize
    // lifecycle state that now belongs to whichever worker reclaimed it.
    // The orphaned 'pending' attempt row this call created is reaped by
    // a future create_zvoove_invitation_attempt call once it too goes
    // stale (see that RPC's own reap step).
    return { outcome: "stale_ownership_lost" };
  }

  // Strict boolean checks, deliberately never bare truthiness: this RPC's
  // own SELECT has no FROM clause, so a genuinely successful call always
  // returns exactly one row — but the response is still untrusted input
  // until its shape is actually confirmed. A malformed/unexpected row
  // must never be silently treated as either legitimate business
  // outcome (a confirmed claim, or a confirmed ineligible applicant) —
  // see the "unexpected_verification_result" branches below.
  const verificationRow = (ownershipRows as unknown[] | null)?.[0] as
    | { owned?: unknown; eligible?: unknown }
    | undefined;

  if (verificationRow === undefined) {
    // RPC succeeded but returned zero rows — structurally shouldn't
    // happen (see above), so this is logged distinctly from a genuine
    // RPC error, but handled identically: ownership cannot be
    // positively established, so nothing here is ever finalized.
    console.error("verify_zvoove_invitation_attempt_ownership_unexpected_result", { reason: "zero_rows" });
    return { outcome: "stale_ownership_lost" };
  }

  if (typeof verificationRow.owned !== "boolean") {
    console.error("verify_zvoove_invitation_attempt_ownership_unexpected_result", { reason: "owned_not_boolean" });
    return { outcome: "stale_ownership_lost" };
  }

  if (verificationRow.owned !== true) {
    // Ownership positively confirmed lost — never call Resend, never
    // finalize lifecycle state that now belongs to whichever worker
    // reclaimed it. Same reasoning as the RPC-error branch above.
    return { outcome: "stale_ownership_lost" };
  }

  // Ownership is now positively established (owned === true). Only from
  // here on may this worker ever finalize the attempt itself.
  if (typeof verificationRow.eligible !== "boolean") {
    // Ownership is genuinely ours, but the eligibility half of the
    // response is malformed/missing — this is NOT evidence that the
    // applicant has actually become ineligible, so it must never be
    // finalized as applicant_no_longer_eligible (that would write a
    // false business conclusion). Never call Resend either. Do nothing
    // durable: the smallest mechanism available is to leave this claim
    // exactly as claim_zvoove_invitation left it, protected by the
    // existing stale-claim reclaim mechanism (10-minute threshold) —
    // the same safety net "stale_ownership_lost" already relies on —
    // rather than inventing a new durable status for a case that should
    // never occur given this RPC's own SELECT (coalesce(..., false)
    // always produces a real boolean for a well-formed row).
    console.error("verify_zvoove_invitation_attempt_ownership_unexpected_result", { reason: "eligible_not_boolean" });
    return { outcome: "unexpected_verification_result" };
  }

  if (verificationRow.eligible === false) {
    // The legitimate business condition: ownership is genuinely ours,
    // but the applicant is no longer in_progress (submitted/completed/
    // archived) — the one case this worker, not some other worker, must
    // resolve. Never call Resend. Finalize the attempt as a confirmed
    // 'failed' outcome (not a silent no-op, unlike the branches above):
    // because claim_zvoove_invitation now also requires applicants.
    // status = 'in_progress', this invitation can never be reclaimed
    // again once released here, so 'failed' is effectively terminal for
    // this row without needing a new status.
    const { error: finalizeError } = await supabase.rpc("finalize_zvoove_invitation_attempt", {
      p_attempt_id: attempt.attemptId,
      p_claim_token: claimed.claim_token,
      p_status: "failed",
      p_error_code: "applicant_no_longer_eligible",
    });

    if (finalizeError) {
      console.error("finalize_zvoove_invitation_attempt_failed", { code: finalizeError.code ?? "UNKNOWN" });
    }

    return { outcome: "applicant_no_longer_eligible" };
  }

  const sendResult = await sendZvooveInvitationEmail({
    recipientEmail: recipient.email,
    invitationUrl: attempt.invitationUrl,
    expiresInDays: ZVOOVE_INVITATION_EXPIRES_IN_DAYS,
    firstName: recipient.first_name,
    // Stable for THIS attempt only, never reused across attempts — each
    // attempt mints its own token, so each attempt's email payload
    // genuinely differs from any other attempt's, and this key must
    // therefore never be shared between them.
    idempotencyKey: `zvoove-invitation:${attempt.attemptId}`,
  });

  if (!sendResult.success && sendResult.ambiguous) {
    // The request threw: the email may already exist. Not finalized — the row stays 'claimed'
    // and the existing staleness reclaim decides when a fresh attempt is minted, exactly as when
    // this used to surface as an exception. Recording 'failed' here would shorten that window.
    console.error("zvoove_invitation_send_outcome_unknown", { code: sendResult.code });
    return { outcome: "send_outcome_unknown" };
  }

  const finalizeStatus = sendResult.success ? "sent" : "failed";
  const { error: finalizeError } = await supabase.rpc("finalize_zvoove_invitation_attempt", {
    p_attempt_id: attempt.attemptId,
    p_claim_token: claimed.claim_token,
    p_status: finalizeStatus,
    p_error_code: sendResult.success ? null : sendResult.code,
  });

  if (finalizeError) {
    // The email outcome above already happened either way — this only
    // means the DB record of it failed to commit. Accepted residual: if
    // the send succeeded but this finalize call fails/crashes, a later
    // reclaim mints a fresh attempt/token rather than resending this
    // one, never invalidating this attempt's own, possibly-already-
    // delivered link (see the migration's own header comment).
    console.error("finalize_zvoove_invitation_attempt_failed", { code: finalizeError.code ?? "UNKNOWN" });
  }

  return sendResult.success ? { outcome: "sent" } : { outcome: "failed", errorCode: sendResult.code };
}

async function finalizeBlocked(
  supabase: ReturnType<typeof createAdminClient>,
  invitationId: string,
  claimToken: string,
  errorCode: string,
): Promise<boolean> {
  const { error } = await supabase.rpc("finalize_zvoove_invitation_blocked", {
    p_invitation_id: invitationId,
    p_claim_token: claimToken,
    p_error_code: errorCode,
  });

  if (error) {
    if (error.code !== "P0002") {
      console.error("finalize_zvoove_invitation_blocked_failed", { code: error.code ?? "UNKNOWN" });
    }
    return false;
  }
  return true;
}

export type ConfigPrecheckResult = { configured: true } | { configured: false; missing: string[] };

/**
 * Checked once per pass, before any claim is taken — never per
 * applicant. Missing configuration is a system/deployment problem, not
 * a per-applicant one: claiming work against it would only burn claim/
 * reclaim cycles and attempt counters for no reason. Deliberately does
 * NOT inherit the existing document-reminder job's per-candidate
 * MISSING_SENDER_CONFIG -> failed pattern (see this ticket's own
 * architecture note) — that feature is untouched by this ticket.
 */
export function checkZvooveInvitationEmailConfig(): ConfigPrecheckResult {
  const missing: string[] = [];
  if (!process.env.RECOVERY_EMAIL_FROM) missing.push("RECOVERY_EMAIL_FROM");
  if (!process.env.RESEND_API_KEY) missing.push("RESEND_API_KEY");
  return missing.length > 0 ? { configured: false, missing } : { configured: true };
}

export type ZvooveInvitationPassSummary = {
  configured: boolean;
  reconciledCount: number;
  attempted: number;
  outcomes: Record<string, number>;
};

const DEFAULT_BATCH_LIMIT = 20;

/**
 * Entry point for a future scheduled job (no scheduler/route wiring in
 * this ticket — see the architecture report's own scheduler-boundary
 * section). Configuration precheck -> reconcile (idempotent T5 handoff)
 * -> list claimable work -> process each independently. One
 * invitation's failure — even an unexpected exception — never stops the
 * batch; every outcome is tallied and the pass continues.
 *
 * The listing (zvoove_invitation_list_claimable) mirrors claim_zvoove_invitation's
 * eligibility, so it also includes stale 'claimed' rows. claim_zvoove_invitation
 * remains the sole authoritative gate: a row another worker claimed in the
 * meantime simply returns "not_claimable", exactly like the equivalent T4
 * listing query already tolerates for concurrent workers.
 */
export async function runZvooveInvitationProcessingPass(
  limit = DEFAULT_BATCH_LIMIT,
): Promise<ZvooveInvitationPassSummary> {
  const configCheck = checkZvooveInvitationEmailConfig();
  if (!configCheck.configured) {
    console.error("zvoove_invitation_pass_aborted_missing_config", { missing: configCheck.missing });
    return { configured: false, reconciledCount: 0, attempted: 0, outcomes: {} };
  }

  const reconcileResult = await reconcileZvooveInvitations();
  const reconciledCount = reconcileResult.success ? reconcileResult.createdCount : 0;

  const supabase = createAdminClient();
  // Only rows claim_zvoove_invitation could claim right now, oldest attempt first. A plain table read would
  // keep rows that can never be claimed again (applicant no longer in progress, archived, suppressed) and rows
  // inside the failed back-off in the batch, where enough of them would crowd out new invitations.
  const { data: rows, error } = await supabase.rpc("zvoove_invitation_list_claimable", { p_limit: limit });

  if (error) {
    console.error("zvoove_invitation_list_pending_failed", { code: error.code ?? "UNKNOWN" });
    return { configured: true, reconciledCount, attempted: 0, outcomes: {} };
  }

  const outcomes: Record<string, number> = {};
  let attempted = 0;

  for (const row of (rows as { id: string }[] | null) ?? []) {
    attempted += 1;
    let outcomeKey: string;
    try {
      const result = await processZvooveInvitation(row.id);
      outcomeKey = result.outcome;
    } catch (err) {
      console.error("zvoove_invitation_process_unexpected_error", {
        message: err instanceof Error ? err.name : "UNKNOWN",
      });
      outcomeKey = "unexpected_error";
    }
    outcomes[outcomeKey] = (outcomes[outcomeKey] ?? 0) + 1;
  }

  return { configured: true, reconciledCount, attempted, outcomes };
}
