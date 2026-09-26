import "server-only";
import { runStage, type StageOutcome } from "./onboarding-cycle";
import {
  runZvooveCandidateListDiscoverySweep,
  type DiscoverySweepSummary,
} from "./inbound/discovery-sweep-service";
import { runZvooveInvitationProcessingPass, type ZvooveInvitationPassSummary } from "./invitation/processing-service";

// Closes the gap opened by the Tickets 2-5 fast-discovery cutover: the
// candidate-list sweep discovers/imports candidates, but never sends
// invitations — that was previously covered only by
// runZvooveOnboardingCycle()'s own invitation stage, triggered by the
// now-disabled powerpeople-zvoove-onboarding.timer. This file is the
// smallest orchestration layer restoring that automatic handoff for
// the new discovery path, mirroring onboarding-cycle.ts's own
// established shape (same runStage wrapper, same "later stage never
// withheld by an earlier stage's failure" contract) rather than
// inventing a new one.
//
// Introduces no new persisted state, no new locking, no new Zvoove/DB
// call of its own: every guarantee here (idempotent reconciliation,
// per-invitation claim fencing) already exists one layer down, in the
// existing invitation pipeline, and does not depend on anything in
// this file.

export type ZvooveDiscoveryCycleSummary = {
  discovery: StageOutcome<DiscoverySweepSummary>;
  invitations: StageOutcome<ZvooveInvitationPassSummary>;
};

/**
 * Runs the candidate-list discovery sweep, then invitation processing,
 * exactly once each, unconditionally, in that order — never skipping
 * invitations because discovery failed or threw. A discovery failure
 * must not prevent invitations from being sent for candidates already
 * imported by an earlier cycle; an invitation failure can never undo
 * discovery's own work — this function never writes anything itself,
 * only calls the two existing entry points, each already
 * transactionally self-contained.
 */
export async function runZvooveDiscoveryCycle(): Promise<ZvooveDiscoveryCycleSummary> {
  const discovery = await runStage(() => runZvooveCandidateListDiscoverySweep());
  const invitations = await runStage(() => runZvooveInvitationProcessingPass());

  return { discovery, invitations };
}

// A discovery-specific superset of onboarding-cycle.ts's own
// CycleOperationalStatus: "discovery_unavailable" has no equivalent
// there because IngestionRunOutcome's `failed` branch never
// distinguishes "the changelog API call failed" from "our own config
// is broken" the way this cycle now needs to (see classifyDiscoveryCycle's
// own doc comment) — kept local to this file rather than widening the
// shared type for a distinction only discovery makes.
export type DiscoveryCycleOperationalStatus = "ok" | "configuration_missing" | "discovery_unavailable" | "unexpected_error";

/**
 * Deterministic classification of a completed discovery cycle for the
 * internal route's own HTTP-status mapping — mirrors
 * classifyOnboardingCycle's contract as closely as this cycle's two
 * stages allow.
 *
 * "unexpected_error" takes precedence over every other classification,
 * same reasoning as classifyOnboardingCycle: an exception escaping a
 * stage's own internal handling is a more severe, less-understood
 * condition than any known, already-named failure state, and must
 * never be masked by one.
 *
 * Unlike ingestion's `IngestionRunOutcome`, `DiscoverySweepSummary` had
 * no equivalent "we could not reliably perform discovery" signal — a
 * failed candidate-list call, a failed prerequisite DB lookup, and a
 * genuinely empty sweep all collapsed into the same zero-count shape
 * (see discovery-sweep-service.ts's now-corrected early-return
 * branches). That summary is now a discriminated union
 * (`outcome: "completed" | "list_failed" | "prerequisite_failed"`)
 * specifically to close this gap: neither a `"list_failed"` result
 * (Zvoove itself could not be asked) nor a `"prerequisite_failed"`
 * result (the office-mapping or known-candidates DB lookup this sweep
 * depends on before it can even attempt discovery failed) may ever be
 * reported as a healthy empty cycle.
 *
 * `list_failed` with `reason === "configuration_error"` (ZVOOVE_API_KEY
 * missing) is classified "configuration_missing", exactly mirroring
 * ingestion's own identical signal. Every other `list_failed` reason
 * (401/403/429/5xx/timeout/network_error/invalid_response/
 * unexpected_status) is a real but not-our-fault upstream failure —
 * Zvoove itself is unreachable or erroring, not a local
 * misconfiguration. `prerequisite_failed` is never a Zvoove-side
 * failure either (it's a Postgres/Supabase error, see
 * discovery-sweep-service.ts's own `OfficeIdsLookupResult`/known-lookup
 * comments) and there is no existing signal anywhere in this codebase
 * that would let it be told apart from an ordinary transient DB hiccup,
 * so no "configuration_missing" claim is made for it either. Both
 * `list_failed` (non-config reasons) and every `prerequisite_failed`
 * are therefore classified identically as "discovery_unavailable" —
 * distinct from "unexpected_error" (reserved for a bug in this
 * codebase's own orchestration, i.e. a stage that threw), since none of
 * these represent our own code misbehaving, only a dependency this
 * sweep could not complete its job without.
 *
 * A per-candidate failure inside a `"completed"` discovery result
 * (one candidate blocked/unresolved/erroring while the list call and
 * both prerequisite lookups themselves succeeded) is deliberately
 * never treated as "discovery_unavailable" — that is an ordinary,
 * already-tallied business-level outcome (see `outcomes` on the
 * "completed" branch), ordinarily retried automatically because import
 * is idempotent, and must never fail the whole systemd cycle on its
 * own.
 *
 * `invitations.configured === false` remains a second, independent
 * configuration-missing signal — same field, same stage, same
 * reasoning as classifyOnboardingCycle's own `invitationsMissingConfig`
 * check.
 */
export function classifyDiscoveryCycle(summary: ZvooveDiscoveryCycleSummary): DiscoveryCycleOperationalStatus {
  const anyStageThrew = summary.discovery.status === "threw" || summary.invitations.status === "threw";

  if (anyStageThrew) {
    return "unexpected_error";
  }

  const discoveryUnavailable =
    summary.discovery.status === "completed" &&
    (summary.discovery.result.outcome === "list_failed" || summary.discovery.result.outcome === "prerequisite_failed");

  const discoveryMissingConfig =
    summary.discovery.status === "completed" &&
    summary.discovery.result.outcome === "list_failed" &&
    summary.discovery.result.reason === "configuration_error";

  const invitationsMissingConfig =
    summary.invitations.status === "completed" && summary.invitations.result.configured === false;

  if (discoveryMissingConfig || invitationsMissingConfig) {
    return "configuration_missing";
  }

  if (discoveryUnavailable) {
    return "discovery_unavailable";
  }

  return "ok";
}
