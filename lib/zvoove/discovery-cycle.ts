import "server-only";
import {
  runZvooveCandidateListDiscoverySweep,
  type DiscoverySweepSummary,
} from "./inbound/discovery-sweep-service";
import { runZvooveInvitationProcessingPass, type ZvooveInvitationPassSummary } from "./invitation/processing-service";

// The one Zvoove scheduler cycle: candidate-list discovery (continuity-
// gated: fresh candidates import, uncertain ones are staged for Office
// review), then invitation processing for everything already imported.
// It replaced the retired changelog-based onboarding cycle, whose catch-up
// role is now covered by the sweep's gap lookback + staging and its safe
// DB-wide retry (see inbound/discovery-sweep-service.ts).
//
// Introduces no new persisted state, no new locking, no new Zvoove/DB
// call of its own: every guarantee here (continuity decision, idempotent
// recording, per-invitation claim fencing) already exists one layer down.

export type StageOutcome<T> = { status: "completed"; result: T } | { status: "threw"; errorName: string };

/**
 * Reduces an unexpected exception to a safe, non-PII error class name —
 * never the message or stack, which could in principle interpolate
 * request-derived data. A later stage is never withheld because an
 * earlier one threw.
 */
export async function runStage<T>(fn: () => Promise<T>): Promise<StageOutcome<T>> {
  try {
    return { status: "completed", result: await fn() };
  } catch (err) {
    return { status: "threw", errorName: err instanceof Error ? err.name : "UNKNOWN" };
  }
}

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

// The operational classification of one discovery cycle, mapped to an HTTP
// status by the internal route: "discovery_unavailable" means we could not
// reliably perform discovery at all (a Zvoove list failure other than missing
// configuration, or a database prerequisite failure) — distinct from
// "configuration_missing" (a missing ZVOOVE_API_KEY or email config) and from
// "unexpected_error" (a stage threw).
export type DiscoveryCycleOperationalStatus = "ok" | "configuration_missing" | "discovery_unavailable" | "unexpected_error";

/**
 * Deterministic classification of a completed discovery cycle for the
 * internal route's own HTTP-status mapping.
 *
 * "unexpected_error" takes precedence over every other classification: an
 * exception escaping a stage's own internal handling is a more severe,
 * less-understood condition than any known, already-named failure state,
 * and must never be masked by one.
 *
 * `DiscoverySweepSummary` is a discriminated union
 * (`outcome: "completed" | "list_failed" | "prerequisite_failed"`) so that
 * neither a `"list_failed"` result (Zvoove itself could not be asked) nor a
 * `"prerequisite_failed"` result (a database step the sweep depends on —
 * the office mapping, the begin/complete of the continuity sweep, the
 * known-candidates lookup — failed) can ever be reported as a healthy empty
 * cycle.
 *
 * `list_failed` with `reason === "configuration_error"` (ZVOOVE_API_KEY
 * missing) is "configuration_missing". Every other `list_failed` reason
 * (401/403/429/5xx/timeout/network_error/invalid_response/
 * unexpected_status) is a real but not-our-fault upstream failure, as is
 * every `prerequisite_failed` (a Postgres/Supabase error with no signal
 * telling it apart from an ordinary transient hiccup): all are
 * "discovery_unavailable" — distinct from "unexpected_error", which is
 * reserved for a bug in this codebase's own orchestration (a stage that
 * threw). In every one of these cases the continuity watermark has NOT
 * advanced (see discovery-sweep-service.ts).
 *
 * A per-candidate failure inside a `"completed"` discovery result (one
 * candidate blocked/unresolved/erroring while the list call and the
 * prerequisite steps themselves succeeded) is deliberately never treated as
 * "discovery_unavailable": it is an ordinary, already-tallied business-level
 * outcome (see `outcomes`), retried automatically because import is
 * idempotent, and must never fail the whole systemd cycle on its own. A
 * sweep that STAGED candidates (gap/bootstrap) is likewise a healthy "ok"
 * cycle — staging is the safe outcome, not a failure.
 *
 * `invitations.configured === false` is a second, independent
 * configuration-missing signal.
 */
export function classifyDiscoveryCycle(summary: ZvooveDiscoveryCycleSummary): DiscoveryCycleOperationalStatus {
  const anyStageThrew = summary.discovery.status === "threw" || summary.invitations.status === "threw";

  if (anyStageThrew) {
    return "unexpected_error";
  }

  const discoveryUnavailable =
    summary.discovery.status === "completed" &&
    (summary.discovery.result.outcome === "list_failed" || summary.discovery.result.outcome === "prerequisite_failed");

  // A sweep that listed candidates but could NOT durably record all of them
  // (a database error recording one, or more unknown candidates than the
  // per-sweep record cap) deliberately leaves the continuity watermark where
  // it was. That is the safe behavior, and it must be explicit: the cycle
  // reports it as unavailable (HTTP 503 -> failed systemd unit) instead of a
  // healthy 200, and the sweep row keeps the safe failure code. The next
  // sweep makes deterministic progress (recorded candidates are known by
  // then), so this clears itself once the backlog is recorded.
  const discoveryDidNotAdvance =
    summary.discovery.status === "completed" &&
    summary.discovery.result.outcome === "completed" &&
    summary.discovery.result.continuityAdvanced === false &&
    summary.discovery.result.listedCount > 0;

  const discoveryMissingConfig =
    summary.discovery.status === "completed" &&
    summary.discovery.result.outcome === "list_failed" &&
    summary.discovery.result.reason === "configuration_error";

  const invitationsMissingConfig =
    summary.invitations.status === "completed" && summary.invitations.result.configured === false;

  if (discoveryMissingConfig || invitationsMissingConfig) {
    return "configuration_missing";
  }

  if (discoveryUnavailable || discoveryDidNotAdvance) {
    return "discovery_unavailable";
  }

  return "ok";
}
