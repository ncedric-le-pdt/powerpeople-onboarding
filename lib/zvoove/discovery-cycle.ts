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
