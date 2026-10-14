import { transferTimeoutMs } from "../transfer-timeout";

// Time budget shared by every document-export step (applicant documents and the Einreichungsnachweis).
// The export claim goes stale after 5 minutes; a phase that outlives it can lose its claim (a later
// export may abandon this attempt, and results recorded afterwards are refused). So no document is
// started unless the work it may need still fits inside the claim, with a margin: uploads and
// read-backs of a large file take up to 60 s each, the candidate path adds lookups, listing and a
// bounded reconciliation, and a retried document may first need a (bounded) presence check.
// Documents that do not fit are NOT attempted - they are reported as not transferred and stay
// retryable; nothing is recorded for them.
export const CLAIM_BUDGET_MS = 270_000; // 4.5 min of the 5 min claim lifetime
export const PER_DOCUMENT_OVERHEAD_MS = 45_000; // lookups, listing, bounded reconciliation, recording
export const MIN_PRESENCE_CHECK_MS = 10_000;

export function documentWorkAllowanceMs(bytes: number): number {
  return 2 * transferTimeoutMs(bytes) + PER_DOCUMENT_OVERHEAD_MS;
}
