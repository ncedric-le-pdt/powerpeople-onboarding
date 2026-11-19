import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { generateResumeToken, hashResumeToken } from "@/lib/applicants/tokens";
import { getBelehrungenInvitationSettings, resolveBelehrungenSendMode } from "@/lib/belehrungen/config";
import { buildBelehrungInvitationUrl } from "@/lib/belehrungen/invitation-links";
import { sendBelehrungInvitationEmail } from "@/lib/email/send-belehrung-invitation-email";

// Durable Belehrungen job: reminders for open invitations, the
// annual-renewal invitation and (BEL-P8) the first invitation of a NEW applicant
// (first qualifying export at or after the go-live cutoff; never a historical one). Same three steps as a manual live send
// (lib/office/belehrung-invitation-service.ts): claim (RPC) -> send
// (provider) -> finalize (RPC); only a confirmed provider acceptance is
// recorded as sent, an uncertain one is 'unknown' and never retried.
// Gates, all fail-closed and independent:
//   * BELEHRUNGEN_SEND_MODE must resolve to 'live' (which also needs the
//     code-level BELEHRUNGEN_LIVE_SENDING_UNLOCKED). 'off': nothing is
//     read or written. 'preview': due work is only counted (dry run).
//   * the database refuses a claim unless live_sending_enabled (P0005)
//   * automatic_reminders_enabled / automatic_renewal_enabled /
//     automatic_invitations_enabled decide what is due at all (renewal
//     additionally needs the interval reviewed, the first invitation the
//     go-live cutoff).

export type BelehrungenJobSummary = {
  mode: "off" | "preview" | "live";
  /** Due items found (preview: what a live run would attempt). */
  due: number;
  sent: number;
  failed: number;
  unknown: number;
  /** Not attempted: duplicate, not due any more, cooldown, in flight, no usable email. */
  skipped: number;
  /** A hard stop was hit (hourly limit, live sending disabled, time budget, database error). */
  stoppedEarly: boolean;
};

type DueRow = { kind: "reminder" | "renewal" | "initial"; applicant_id: string; ref_id: string; sequence: number };
type ClaimRow = {
  outcome: string;
  send_id: string | null;
  recipient_email: string | null;
  first_name: string | null;
  expires_at: string | null;
};

const BATCH_LIMIT = 100;
const TIME_BUDGET_MS = 90_000;

function logFailure(operation: string, code: string | undefined | null) {
  // Fixed operation string + error code only: never tokens, hashes, emails.
  console.error(operation, { code: code ?? "UNKNOWN" });
}

export async function runBelehrungenJobs(now: () => number = Date.now): Promise<BelehrungenJobSummary> {
  const mode = resolveBelehrungenSendMode();
  const summary: BelehrungenJobSummary = { mode, due: 0, sent: 0, failed: 0, unknown: 0, skipped: 0, stoppedEarly: false };
  if (mode === "off") return summary;

  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("belehrung_job_list_due", { p_limit: BATCH_LIMIT });
  if (error || !Array.isArray(data)) {
    logFailure("Failed to list due Belehrung jobs", error?.code);
    summary.stoppedEarly = true;
    return summary;
  }
  const due = data as DueRow[];
  summary.due = due.length;
  if (mode === "preview") return summary;

  const settings = getBelehrungenInvitationSettings();
  const deadline = now() + TIME_BUDGET_MS;

  for (const item of due) {
    if (now() > deadline) {
      summary.stoppedEarly = true;
      break;
    }
    const rawToken = generateResumeToken();
    const expiresAt = new Date(now() + settings.ttlDays * 24 * 60 * 60 * 1000);
    const requestKey =
      item.kind === "reminder"
        ? `belehrung-reminder:${item.ref_id}:${item.sequence}`
        : item.kind === "initial"
          ? `belehrung-initial:${item.ref_id}:${item.sequence}`
          : `belehrung-renewal:${item.ref_id}`;

    const claimResult = await supabase.rpc("belehrung_job_claim_send", {
      p_kind: item.kind,
      p_ref_id: item.ref_id,
      p_token_hash: hashResumeToken(rawToken),
      p_expires_at: expiresAt.toISOString(),
      p_request_key: requestKey,
      p_cooldown_seconds: settings.cooldownSeconds,
      p_hourly_limit: settings.hourlyLimit,
    });
    if (claimResult.error) {
      logFailure("Failed to claim Belehrung job send", claimResult.error.code);
      summary.stoppedEarly = true;
      if (claimResult.error.code === "P0005") break;
      continue;
    }
    const claim = (claimResult.data as ClaimRow[] | null)?.[0];
    if (!claim) {
      logFailure("Failed to claim Belehrung job send", "UNEXPECTED_RESPONSE_SHAPE");
      summary.stoppedEarly = true;
      continue;
    }
    if (claim.outcome === "rate_limited") {
      summary.stoppedEarly = true;
      break;
    }
    if (claim.outcome !== "claimed") {
      summary.skipped += 1;
      continue;
    }
    if (!claim.send_id || !claim.recipient_email || !claim.expires_at) {
      logFailure("Failed to claim Belehrung job send", "UNEXPECTED_RESPONSE_SHAPE");
      summary.stoppedEarly = true;
      continue;
    }

    let linkUrl: string;
    try {
      linkUrl = buildBelehrungInvitationUrl(rawToken);
    } catch {
      logFailure("Failed to build Belehrung invitation link", "INVALID_URL_CONFIG");
      await finalize(claim.send_id, "failed", null, "INVALID_URL_CONFIG");
      summary.failed += 1;
      continue;
    }

    const sendResult = await sendBelehrungInvitationEmail({
      kind: item.kind === "reminder" ? "reminder" : "initial",
      linkUrl,
      expiresAt: new Date(claim.expires_at),
      firstName: claim.first_name,
      recipientEmail: claim.recipient_email,
      idempotencyKey: `belehrung-invitation:${claim.send_id}`,
    });

    if (sendResult.status === "rejected") {
      await finalize(claim.send_id, "failed", null, sendResult.code);
      summary.failed += 1;
    } else if (sendResult.status === "unknown") {
      await finalize(claim.send_id, "unknown", null, sendResult.code);
      summary.unknown += 1;
    } else {
      // Accepted by the provider. If recording fails the send stays
      // 'claimed' (blocks duplicates) and expires to 'unknown' later.
      await finalize(claim.send_id, "sent", sendResult.messageId, null);
      summary.sent += 1;
    }
  }
  return summary;
}

async function finalize(
  sendId: string,
  outcome: "sent" | "failed" | "unknown",
  providerMessageId: string | null,
  errorCode: string | null,
): Promise<void> {
  const { error } = await createAdminClient().rpc("belehrung_job_finalize_send", {
    p_send_id: sendId,
    p_outcome: outcome,
    p_provider_message_id: providerMessageId,
    p_error_code: errorCode,
  });
  if (error) logFailure("Failed to finalize Belehrung job send", error.code);
}
