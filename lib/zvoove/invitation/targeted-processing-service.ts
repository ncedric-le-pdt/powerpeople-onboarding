import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { reconcileZvooveInvitations } from "./reconciliation-service";
import { checkZvooveInvitationEmailConfig, processZvooveInvitation, type ProcessInvitationOutcome } from "./processing-service";

export type TargetedInvitationOutcome =
  | { outcome: "not_configured" }
  | { outcome: "not_eligible" }
  | { outcome: "already_sent" }
  | { outcome: "blocked_data" }
  | { outcome: "internal_error" }
  | ProcessInvitationOutcome;

/**
 * Processes invitation work for exactly one applicant — the targeted
 * counterpart to runZvooveInvitationProcessingPass's batch pass, for a
 * narrowly-scoped internal operational route (never Zvoove ingestion,
 * never candidate processing, never a batch/list query).
 *
 * Sequence: config precheck -> applicant lifecycle check -> resolve the
 * applicant's own imported inbound candidate (exactly one, or fail
 * closed) -> call the existing, unmodified reconcileZvooveInvitations()
 * (global by construction, but idempotent and inert on its own — it
 * only creates a durable 'pending' row, never claims or sends anything)
 * -> resolve ONLY this applicant's own invitation row by its unique
 * zvoove_inbound_candidate_id key (never a batch/list query against
 * applicant_invitations) -> delegate to the existing, unmodified
 * processZvooveInvitation() for that one invitation id.
 *
 * If reconciliation concurrently creates 'pending' rows for other
 * eligible applicants (the real periodic pass would do exactly the
 * same thing), this function never looks at them, never claims them,
 * never processes them — they are simply left pending, in the same
 * resting state the real system already tolerates under normal
 * operation.
 *
 * "not_eligible" is reserved for expected domain conditions (applicant
 * not found, wrong lifecycle status, no valid imported inbound link) —
 * deliberately collapsed into one outcome so a caller can never
 * distinguish "doesn't exist" from "exists but ineligible" from the
 * response alone. Genuinely unexpected/impossible internal states
 * (multiple inbound rows claiming the same applicant, reconciliation
 * itself failing, or the target's own invitation row missing
 * immediately after a successful reconcile) are "internal_error" —
 * never silently reinterpreted as a normal domain outcome.
 */
export async function processInvitationForApplicant(applicantId: string): Promise<TargetedInvitationOutcome> {
  const configCheck = checkZvooveInvitationEmailConfig();
  if (!configCheck.configured) {
    console.error("zvoove_targeted_invitation_aborted_missing_config", { missing: configCheck.missing });
    return { outcome: "not_configured" };
  }

  const supabase = createAdminClient();

  const { data: applicantRows, error: applicantError } = await supabase
    .from("applicants")
    .select("status")
    .eq("id", applicantId);

  if (applicantError) {
    console.error("zvoove_targeted_invitation_applicant_lookup_failed", { code: applicantError.code ?? "UNKNOWN" });
    return { outcome: "internal_error" };
  }

  const applicant = (applicantRows as { status: string }[] | null)?.[0];
  if (!applicant || applicant.status !== "in_progress") {
    // Existence-collapsed: "doesn't exist" and "exists but not
    // in_progress" must never be distinguishable from the response.
    return { outcome: "not_eligible" };
  }

  const { data: inboundRows, error: inboundError } = await supabase
    .from("zvoove_inbound_candidates")
    .select("id")
    .eq("applicant_id", applicantId)
    .eq("status", "imported");

  if (inboundError) {
    console.error("zvoove_targeted_invitation_inbound_lookup_failed", { code: inboundError.code ?? "UNKNOWN" });
    return { outcome: "internal_error" };
  }

  const inboundCandidates = (inboundRows as { id: string }[] | null) ?? [];
  if (inboundCandidates.length === 0) {
    return { outcome: "not_eligible" };
  }
  if (inboundCandidates.length > 1) {
    // The schema permits more than one zvoove_inbound_candidates row to
    // reference the same applicant_id (a plain FK, no uniqueness
    // constraint) even though the normal import path never produces
    // this. Never guess which row is "the" target — fail closed.
    console.error("zvoove_targeted_invitation_ambiguous_inbound_state", { count: inboundCandidates.length });
    return { outcome: "internal_error" };
  }

  const inboundCandidateId = inboundCandidates[0].id;

  // Global by construction, but inert on its own: creates at most one
  // durable 'pending' row for this applicant's own inbound candidate
  // (ON CONFLICT DO NOTHING if one already exists) and, as a side
  // effect, possibly for other currently-eligible applicants too —
  // never claimed, never sent, never even read by this function.
  const reconcileResult = await reconcileZvooveInvitations();
  if (!reconcileResult.success) {
    return { outcome: "internal_error" };
  }

  // Resolve ONLY this applicant's own invitation row, by the same
  // unique key zvoove_invitation_reconcile() itself upserts on — never
  // a batch/list query against applicant_invitations.
  const { data: invitationRows, error: invitationError } = await supabase
    .from("applicant_invitations")
    .select("id, status")
    .eq("zvoove_inbound_candidate_id", inboundCandidateId);

  if (invitationError) {
    console.error("zvoove_targeted_invitation_lookup_failed", { code: invitationError.code ?? "UNKNOWN" });
    return { outcome: "internal_error" };
  }

  const invitation = (invitationRows as { id: string; status: string }[] | null)?.[0];
  if (!invitation) {
    // Verified eligible above, reconciliation just completed
    // successfully, yet no invitation row exists for this candidate —
    // an impossible state given the current schema/RPC contract, never
    // a normal "not eligible" case.
    console.error("zvoove_targeted_invitation_missing_after_reconcile", {});
    return { outcome: "internal_error" };
  }

  if (invitation.status === "sent") {
    // The one new protection this function adds beyond delegating:
    // never re-attempt an already-terminal invitation. (Even without
    // this check, claim_zvoove_invitation's own claimable-status
    // filter would already reject a 'sent' row — this is a clearer,
    // more specific outcome for the caller, not a new safety
    // mechanism.)
    return { outcome: "already_sent" };
  }

  if (invitation.status === "blocked_data") {
    // Same reasoning: claim_zvoove_invitation already excludes
    // blocked_data from its claimable set. Reported distinctly here
    // purely for a clearer caller-facing outcome.
    return { outcome: "blocked_data" };
  }

  // pending / failed / claimed — delegate entirely to the existing,
  // unmodified processor. Every claim/CAS/staleness/reclaim/retry
  // semantic, and every T-EMAIL-SAFETY ownership+eligibility check, is
  // exactly the same as the real periodic pass would apply.
  return processZvooveInvitation(invitation.id);
}
