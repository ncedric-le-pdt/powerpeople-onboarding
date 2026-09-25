import "server-only";
import { runZvooveInboundIngestion, type IngestionRunOutcome } from "./inbound/ingestion-service";
import { runZvooveInboundProcessingPass, type ProcessingPassSummary } from "./inbound/processing-service";
import { runZvooveInvitationProcessingPass, type ZvooveInvitationPassSummary } from "./invitation/processing-service";

// Ticket T8A — the smallest orchestration layer over three already-
// independent, already-safe stages. This file introduces no new
// persisted state, no new locking, and no new Zvoove/DB call of its
// own: every guarantee (idempotent discovery, per-candidate/per-
// invitation claim fencing, non-invalidating attempt tokens) already
// exists one layer down, in T4/T5/T6, and does not depend on anything
// here. See the T8 architecture report for why no outer cycle-level
// lock is introduced: the existing fencing is already proven safe
// under genuine concurrent execution (two workers racing the same
// claim), which subsumes the milder "a scheduler retried while the
// previous run was still executing" case this orchestrator could
// otherwise create.

export type StageOutcome<T> = { status: "completed"; result: T } | { status: "threw"; errorName: string };

export type ZvooveOnboardingCycleSummary = {
  ingestion: StageOutcome<IngestionRunOutcome>;
  processing: StageOutcome<ProcessingPassSummary>;
  invitations: StageOutcome<ZvooveInvitationPassSummary>;
};

/**
 * Reduces an unexpected exception to a safe, non-PII error class name —
 * the same convention already used by processing-service.ts's (both
 * T5's and T6's) own unexpected-error branches
 * (`err instanceof Error ? err.name : "UNKNOWN"`) — never the message
 * or stack, which could in principle interpolate request-derived data.
 *
 * Exported so other Zvoove multi-stage orchestrators (see
 * discovery-cycle.ts) reuse this exact wrapper rather than duplicating
 * it — the failure-isolation contract it provides must stay identical
 * across every cycle that relies on it.
 */
export async function runStage<T>(fn: () => Promise<T>): Promise<StageOutcome<T>> {
  try {
    return { status: "completed", result: await fn() };
  } catch (err) {
    return { status: "threw", errorName: err instanceof Error ? err.name : "UNKNOWN" };
  }
}

/**
 * Runs ingestion, inbound processing/import, and invitation processing
 * exactly once each, unconditionally, in that order — never skipping a
 * later stage because an earlier one failed or threw. Previously
 * discovered/imported rows are durable state independent of what this
 * specific cycle's earlier stages did, so there is never a reason to
 * withhold a later stage on that basis:
 *   - an ingestion failure must not prevent processing of candidates
 *     already discovered by an earlier cycle;
 *   - a processing failure must not prevent invitations from being
 *     sent for candidates already imported by an earlier cycle;
 *   - an invitation failure must never undo T4/T5's own work — it
 *     can't: this function never writes anything itself, only calls
 *     the three existing entry points, each already transactionally
 *     self-contained.
 *
 * None of the three existing functions is documented to throw under
 * its own normal failure paths (each already reduces its own internal
 * failures to a typed result), but runStage wraps every call anyway —
 * the same defense-in-depth discipline those functions already apply
 * one level down to their own per-item work, not a signal that any of
 * them is expected to throw in practice.
 */
export async function runZvooveOnboardingCycle(): Promise<ZvooveOnboardingCycleSummary> {
  const ingestion = await runStage(() => runZvooveInboundIngestion());
  const processing = await runStage(() => runZvooveInboundProcessingPass());
  const invitations = await runStage(() => runZvooveInvitationProcessingPass());

  return { ingestion, processing, invitations };
}

export type CycleOperationalStatus = "ok" | "configuration_missing" | "unexpected_error";

/**
 * Deterministic classification of a completed cycle for the internal
 * route's own HTTP-status mapping — derived strictly from each stage's
 * own existing, precise result fields, never from candidate/invitation-
 * level outcome counts (which would require guessing: e.g. a batch of
 * `processing_failed` outcomes already legitimately covers ordinary
 * transient failures per Ticket T7's own investigation, not only a
 * missing-config condition).
 *
 * "unexpected_error" takes precedence over "configuration_missing":
 * an exception escaping a stage's own internal handling is a more
 * severe, less-understood condition than a known, already-named
 * missing-configuration state, and must never be masked by it.
 *
 * Ingestion's `reason === "configuration_error"` is the one
 * deterministic "Zvoove is unconfigured" signal available anywhere in
 * these three contracts (set only when ZVOOVE_API_KEY is missing,
 * caught inside zvooveGet and propagated untouched) — T5's own
 * ProcessingPassSummary provides no equivalent signal (its `outcomes`
 * map aggregates outcome *names*, never error codes), but T5 shares
 * the identical ZVOOVE_API_KEY dependency and always runs after
 * ingestion in the same cycle, so ingestion's own signal already,
 * deterministically, covers this cycle's true root cause. No separate
 * T5-specific config check is invented here. If T5 ever gains a Zvoove
 * call that does not route through the same client/config path, this
 * assumption would need revisiting.
 *
 * `not_activated` and `lease_busy` are both classified "ok" — the
 * former is the deliberate, expected state until a human explicitly
 * activates polling (never done by this module), and the latter is
 * the ingestion lease fencing working exactly as designed, not a
 * failure. A `failed` ingestion outcome for any reason other than
 * `configuration_error` (a transient Zvoove/network hiccup) is also
 * "ok" — not deterministically distinguishable from "our own
 * configuration is broken," and will simply retry next cycle.
 */
export function classifyOnboardingCycle(summary: ZvooveOnboardingCycleSummary): CycleOperationalStatus {
  const anyStageThrew =
    summary.ingestion.status === "threw" ||
    summary.processing.status === "threw" ||
    summary.invitations.status === "threw";

  if (anyStageThrew) {
    return "unexpected_error";
  }

  const ingestionMissingConfig =
    summary.ingestion.status === "completed" &&
    summary.ingestion.result.outcome === "failed" &&
    summary.ingestion.result.reason === "configuration_error";

  const invitationsMissingConfig =
    summary.invitations.status === "completed" && summary.invitations.result.configured === false;

  if (ingestionMissingConfig || invitationsMissingConfig) {
    return "configuration_missing";
  }

  return "ok";
}
