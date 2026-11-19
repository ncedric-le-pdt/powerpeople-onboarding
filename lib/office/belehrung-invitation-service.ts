import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { generateResumeToken, hashResumeToken } from "@/lib/applicants/tokens";
import { getBelehrungenInvitationSettings, resolveBelehrungenSendMode } from "@/lib/belehrungen/config";
import { buildBelehrungInvitationUrl, buildBelehrungPreviewUrl } from "@/lib/belehrungen/invitation-links";
import { sendBelehrungInvitationEmail } from "@/lib/email/send-belehrung-invitation-email";
import { buildBelehrungInvitationEmail } from "@/lib/email/templates/belehrung-invitation";
import type { Branch } from "@/lib/data/branches";
import type {
  InvitationEvent,
  InvitationKind,
  InvitationOutcome,
  InvitationState,
  InvitationTarget,
  InvitationTargetEligibility,
} from "@/lib/belehrungen/invitation-types";

// Flow of a LIVE send: claim (RPC, one transaction under the applicant
// lock) -> send (provider) -> finalize (RPC). Only a confirmed provider
// acceptance finalizes as 'sent', which is the only thing that moves an
// employee to Geschickt. A rejected send finalizes as 'failed'; an
// uncertain one as 'unknown' and is never retried automatically.
// Preview mode records an event only; off mode touches nothing.
// officeUserId / officeBranch must be the server-verified session's.

export type InvitationAttemptResult = {
  outcome: InvitationOutcome;
  /** cooldown only */
  retryAfterSeconds?: number;
  /** prepared_preview only: what would have been sent (link is a non-token placeholder) */
  preview?: { subject: string; text: string; recipientEmail: string };
};

type ClaimRow = {
  outcome: string;
  send_id: string | null;
  recipient_email: string | null;
  first_name: string | null;
  expires_at: string | null;
  retry_after_seconds: number | null;
};

type PreviewRow = { outcome: string; recipient_email: string | null; first_name: string | null };

const CLAIM_REJECTIONS = new Set([
  "duplicate_request",
  "in_flight",
  "rate_limited",
  "not_eligible",
  "already_invited",
  "not_invited",
  "missing_email",
  "invalid_email",
  "historical_unconfirmed",
  "cooldown",
]);

function logFailure(operation: string, code: string | undefined | null) {
  // Fixed operation string + error code only: never tokens, hashes, emails.
  console.error(operation, { code: code ?? "UNKNOWN" });
}

export async function attemptBelehrungInvitation(input: {
  applicantId: string;
  kind: InvitationKind;
  requestKey: string;
  officeUserId: string;
  officeBranch: Branch;
  /** Explicit confirmation of a first invitation to a historical (paper) applicant. Single invitations only. */
  historicalConfirmed?: boolean;
}): Promise<InvitationAttemptResult> {
  const mode = resolveBelehrungenSendMode();
  if (mode === "off") {
    return { outcome: "sending_disabled" };
  }
  const supabase = createAdminClient();

  if (mode === "preview") {
    const { data, error } = await supabase.rpc("office_record_belehrung_invitation_preview", {
      p_applicant_id: input.applicantId,
      p_office_user_id: input.officeUserId,
      p_office_branch: input.officeBranch,
      p_kind: input.kind,
    });
    if (error) {
      if (error.code === "P0002") return { outcome: "not_found" };
      logFailure("Failed to record Belehrung invitation preview", error.code);
      return { outcome: "error" };
    }
    const row = (data as PreviewRow[] | null)?.[0];
    if (!row) {
      logFailure("Failed to record Belehrung invitation preview", "UNEXPECTED_RESPONSE_SHAPE");
      return { outcome: "error" };
    }
    if (row.outcome !== "ok" || !row.recipient_email) {
      return { outcome: toOutcome(row.outcome) };
    }
    const content = buildBelehrungInvitationEmail({
      kind: input.kind,
      linkUrl: buildBelehrungPreviewUrl(),
      expiresAt: null,
      firstName: row.first_name,
    });
    return {
      outcome: "prepared_preview",
      preview: { subject: content.subject, text: content.text, recipientEmail: row.recipient_email },
    };
  }

  // mode === "live"
  const settings = getBelehrungenInvitationSettings();
  const rawToken = generateResumeToken();
  const expiresAt = new Date(Date.now() + settings.ttlDays * 24 * 60 * 60 * 1000);

  const { data, error } = await supabase.rpc("office_claim_belehrung_invitation", {
    p_applicant_id: input.applicantId,
    p_office_user_id: input.officeUserId,
    p_office_branch: input.officeBranch,
    p_kind: input.kind,
    p_token_hash: hashResumeToken(rawToken),
    p_expires_at: expiresAt.toISOString(),
    p_request_key: input.requestKey,
    p_cooldown_seconds: settings.cooldownSeconds,
    p_hourly_limit: settings.hourlyLimit,
    p_historical_confirmed: input.historicalConfirmed === true,
  });

  if (error) {
    if (error.code === "P0002") return { outcome: "not_found" };
    if (error.code === "P0005") return { outcome: "sending_disabled" };
    logFailure("Failed to claim Belehrung invitation", error.code);
    return { outcome: "error" };
  }

  const claim = (data as ClaimRow[] | null)?.[0];
  if (!claim) {
    logFailure("Failed to claim Belehrung invitation", "UNEXPECTED_RESPONSE_SHAPE");
    return { outcome: "error" };
  }
  if (claim.outcome !== "claimed") {
    if (!CLAIM_REJECTIONS.has(claim.outcome)) {
      logFailure("Failed to claim Belehrung invitation", "UNEXPECTED_OUTCOME");
      return { outcome: "error" };
    }
    return {
      outcome: toOutcome(claim.outcome),
      ...(claim.outcome === "cooldown" ? { retryAfterSeconds: claim.retry_after_seconds ?? 60 } : {}),
    };
  }
  if (!claim.send_id || !claim.recipient_email || !claim.expires_at) {
    logFailure("Failed to claim Belehrung invitation", "UNEXPECTED_RESPONSE_SHAPE");
    return { outcome: "error" };
  }

  let linkUrl: string;
  try {
    linkUrl = buildBelehrungInvitationUrl(rawToken);
  } catch {
    // Nothing was sent, so this is a confirmed failure.
    logFailure("Failed to build Belehrung invitation link", "INVALID_URL_CONFIG");
    await finalize(claim.send_id, input.officeUserId, "failed", null, "INVALID_URL_CONFIG");
    return { outcome: "delivery_failed" };
  }

  const sendResult = await sendBelehrungInvitationEmail({
    kind: input.kind,
    linkUrl,
    expiresAt: new Date(claim.expires_at),
    firstName: claim.first_name,
    recipientEmail: claim.recipient_email,
    idempotencyKey: `belehrung-invitation:${claim.send_id}`,
  });

  if (sendResult.status === "rejected") {
    await finalize(claim.send_id, input.officeUserId, "failed", null, sendResult.code);
    return { outcome: "delivery_failed" };
  }
  if (sendResult.status === "unknown") {
    await finalize(claim.send_id, input.officeUserId, "unknown", null, sendResult.code);
    return { outcome: "delivery_unknown" };
  }

  // The provider accepted it. If recording that fails the send stays
  // 'claimed' (blocking duplicates) and is expired to 'unknown' later:
  // never shown as Geschickt without a confirmed record.
  const recorded = await finalize(claim.send_id, input.officeUserId, "sent", sendResult.messageId, null);
  if (recorded === null) return { outcome: "sent_unrecorded" };
  return { outcome: recorded === "revoked" ? "sent_link_revoked" : "sent" };
}

function toOutcome(value: string): InvitationOutcome {
  return (CLAIM_REJECTIONS.has(value) ? value : "error") as InvitationOutcome;
}

/** 'recorded' | 'revoked' | 'not_claimed', or null when the database call failed. */
async function finalize(
  sendId: string,
  officeUserId: string,
  outcome: "sent" | "failed" | "unknown",
  providerMessageId: string | null,
  errorCode: string | null,
): Promise<string | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_finalize_belehrung_send", {
    p_send_id: sendId,
    p_office_user_id: officeUserId,
    p_outcome: outcome,
    p_provider_message_id: providerMessageId,
    p_error_code: errorCode,
  });
  if (error) {
    logFailure("Failed to finalize Belehrung send", error.code);
    return null;
  }
  if (data === "not_claimed") {
    logFailure("Failed to finalize Belehrung send", "NOT_CLAIMED");
    return null;
  }
  return typeof data === "string" ? data : null;
}

export type BulkInvitationResult = { applicantId: string; result: InvitationAttemptResult };

/**
 * Sequential on purpose (provider-friendly, and a rate limit can stop the
 * rest). Each employee gets its own request key derived from the bulk
 * key, so a repeated submission of the same bulk is a per-employee
 * duplicate_request, never a second email.
 *
 * A bulk never carries the historical confirmation: a historical (paper) applicant in the selection comes back as
 * historical_unconfirmed and nothing is sent to them. They are invited one by one, with confirmation.
 */
export async function attemptBulkBelehrungInvitations(input: {
  applicantIds: string[];
  bulkRequestKey: string;
  officeUserId: string;
  officeBranch: Branch;
}): Promise<BulkInvitationResult[]> {
  const results: BulkInvitationResult[] = [];
  let stopped: InvitationOutcome | null = null;
  for (const applicantId of input.applicantIds) {
    if (stopped) {
      results.push({ applicantId, result: { outcome: stopped } });
      continue;
    }
    const result = await attemptBelehrungInvitation({
      applicantId,
      kind: "initial",
      requestKey: `${input.bulkRequestKey}:${applicantId}`,
      officeUserId: input.officeUserId,
      officeBranch: input.officeBranch,
    });
    if (result.outcome === "rate_limited" || result.outcome === "sending_disabled") stopped = result.outcome;
    results.push({ applicantId, result });
  }
  return results;
}

type TargetRow = {
  applicant_id: string;
  first_name: string | null;
  last_name: string | null;
  personalnummer: string;
  recipient_email: string | null;
  email_overridden: boolean;
  eligibility: InvitationTargetEligibility;
  is_historical: boolean;
};

export async function getBelehrungInvitationTargets(
  applicantIds: string[],
  officeUserId: string,
  officeBranch: Branch,
): Promise<InvitationTarget[]> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_belehrung_invitation_targets", {
    p_applicant_ids: applicantIds,
    p_office_user_id: officeUserId,
    p_office_branch: officeBranch,
  });
  if (error || !Array.isArray(data)) {
    logFailure("Failed to load Belehrung invitation targets", error?.code ?? "UNEXPECTED_RESPONSE_SHAPE");
    throw new Error("Failed to load Belehrung invitation targets");
  }
  return (data as TargetRow[]).map((row) => ({
    applicantId: row.applicant_id,
    firstName: row.first_name,
    lastName: row.last_name,
    personalnummer: row.personalnummer,
    recipientEmail: row.recipient_email,
    emailOverridden: row.email_overridden,
    eligibility: row.eligibility,
    isHistorical: row.is_historical === true,
  }));
}

export type CorrectEmailOutcome = "corrected" | "unchanged" | "in_flight" | "invalid_email" | "not_found" | "error";

export async function correctBelehrungInvitationEmail(input: {
  applicantId: string;
  newEmail: string;
  officeUserId: string;
  officeBranch: Branch;
}): Promise<{ outcome: CorrectEmailOutcome; invitationRevoked: boolean }> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_correct_belehrung_email", {
    p_applicant_id: input.applicantId,
    p_new_email: input.newEmail,
    p_office_user_id: input.officeUserId,
    p_office_branch: input.officeBranch,
    p_mode: resolveBelehrungenSendMode() === "live" ? "live" : "preview",
  });
  if (error) {
    if (error.code === "P0002") return { outcome: "not_found", invitationRevoked: false };
    logFailure("Failed to correct Belehrung invitation email", error.code);
    return { outcome: "error", invitationRevoked: false };
  }
  const row = (data as { outcome: string; invitation_revoked: boolean }[] | null)?.[0];
  if (!row || !["corrected", "unchanged", "in_flight", "invalid_email"].includes(row.outcome)) {
    logFailure("Failed to correct Belehrung invitation email", "UNEXPECTED_RESPONSE_SHAPE");
    return { outcome: "error", invitationRevoked: false };
  }
  return { outcome: row.outcome as CorrectEmailOutcome, invitationRevoked: row.invitation_revoked === true };
}

export type ResolveUnknownSendOutcome = "delivered" | "not_delivered" | "link_revoked" | "not_unknown" | "not_found" | "error";

/** Explicit Office resolution of a send whose delivery outcome was 'unknown'. Sends nothing, never retries. */
export async function resolveBelehrungUnknownSend(input: {
  applicantId: string;
  sendId: string;
  resolution: "delivered" | "not_delivered";
  officeUserId: string;
  officeBranch: Branch;
}): Promise<ResolveUnknownSendOutcome> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_resolve_belehrung_unknown_send", {
    p_applicant_id: input.applicantId,
    p_send_id: input.sendId,
    p_resolution: input.resolution,
    p_office_user_id: input.officeUserId,
    p_office_branch: input.officeBranch,
  });
  if (error) {
    if (error.code === "P0002") return "not_found";
    logFailure("Failed to resolve unknown Belehrung send", error.code);
    return "error";
  }
  if (data === "delivered" || data === "not_delivered" || data === "link_revoked" || data === "not_unknown") return data;
  logFailure("Failed to resolve unknown Belehrung send", "UNEXPECTED_RESPONSE_SHAPE");
  return "error";
}

type StateJson = {
  cycle_status: InvitationState["cycleStatus"];
  invitation_status: InvitationState["invitationStatus"];
  invited_at: string | null;
  original_email: string | null;
  invitation_email: string | null;
  email_overridden: boolean;
  email_changed_at: string | null;
  email_changed_by_name: string | null;
  send_in_flight: boolean;
  unknown_sends?: { send_id: string; kind: InvitationKind; at: string }[];
  events: {
    event_type: InvitationEvent["eventType"];
    mode: InvitationEvent["mode"];
    created_at: string;
    actor_name: string | null;
    error_code: string | null;
  }[];
};

/** null = unknown / other branch / not exported (same P0002 as the employee RPC). */
export async function getBelehrungInvitationState(
  applicantId: string,
  officeBranch: Branch,
): Promise<InvitationState | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_belehrung_invitation_state", {
    p_applicant_id: applicantId,
    p_office_branch: officeBranch,
  });
  if (error?.code === "P0002") return null;
  const state = data as StateJson | null;
  if (error || !state || !Array.isArray(state.events)) {
    logFailure("Failed to load Belehrung invitation state", error?.code ?? "UNEXPECTED_RESPONSE_SHAPE");
    throw new Error("Failed to load Belehrung invitation state");
  }
  return {
    cycleStatus: state.cycle_status,
    invitationStatus: state.invitation_status,
    invitedAt: state.invited_at,
    originalEmail: state.original_email,
    invitationEmail: state.invitation_email,
    emailOverridden: state.email_overridden,
    emailChangedAt: state.email_changed_at,
    emailChangedByName: state.email_changed_by_name,
    sendInFlight: state.send_in_flight,
    unknownSends: (state.unknown_sends ?? []).map((u) => ({ sendId: u.send_id, kind: u.kind, at: u.at })),
    events: state.events.map((event) => ({
      eventType: event.event_type,
      mode: event.mode,
      createdAt: event.created_at,
      actorName: event.actor_name,
      errorCode: event.error_code,
    })),
  };
}

/** Server-side token check for the (placeholder) landing route. Hashing happens here. */
export async function validateBelehrungInvitationToken(rawToken: string): Promise<"valid" | "expired" | "invalid"> {
  if (!rawToken || rawToken.length > 200) return "invalid";
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("belehrung_validate_invitation_token", {
    p_token_hash: hashResumeToken(rawToken),
  });
  if (error) {
    logFailure("Failed to validate Belehrung invitation token", error.code);
    throw new Error("Failed to validate Belehrung invitation token");
  }
  return data === "valid" || data === "expired" ? data : "invalid";
}
