import "server-only";
import { createHash } from "node:crypto";
import { isAmbiguousZvooveError, type ZvooveError } from "../errors";
import { zvoovePostJson } from "../http-client";
import { getZvooveEmployeeOsh } from "../osh-service";
import { toZvooveOshType, type OshType, type ZvooveEmployeeOshRecord } from "../schemas/osh";
import { isBelehrungOshExportEnabled } from "./osh-export-gate";
import {
  claimOshExport,
  clearOshBlock,
  enqueueOshExports,
  failOshExport,
  finalizeOshExport,
  listClaimableOshExports,
  listReconciliationOshExports,
  markOshChecked,
  noteOshBlock,
  sweepStaleOshExports,
  type OshExportRow,
} from "./osh-export-rpc";
import { getValidatedOshMapping } from "./osh-mapping";
import { resolveVerifiedEmployee } from "./verified-employee-resolver";

// BEL-P5: exports a submitted Belehrung's pass date / renewal date to the zvoove employee OSH record
// (POST /temp-staffing-de/v1/employees/{id}/osh). Safety rules, in order of importance:
//   * gated OFF by default (BELEHRUNGEN_OSH_EXPORT_ENABLED); with the gate off nothing runs;
//   * only for a training with a VALIDATED mapping (belehrung_osh_mappings, empty by default);
//   * only for a zvoove EMPLOYEE (OSH is employee-only) whose LIVE record proves the applicant's stored
//     Personalnummer (verified-employee-resolver.ts); a still-candidate applicant waits, an identity that
//     cannot be established blocks the write and is reported, never guessed;
//   * no DELETE and no idempotency key exist, so before any POST the employee's OSH records are read and
//     an existing identical record is adopted instead of written again;
//   * an uncertain POST outcome is reconciled by exact match only and otherwise stays
//     reconciliation_required forever, never re-sent;
//   * NO file and NO notes are sent (business decision pending).

// Retry: a 'failed' row (certainly not written) is retried with backoff (5 min, 15 min, 1 h, 3 h, 6 h, set by the
// database when the attempt fails), up to 6 automatic attempts, about 10 hours in total. After that it stays
// 'failed' and is shown to Office as exhausted: it is never silently dropped and never retried automatically
// again, only manually (Package 3 controls).
export const OSH_MAX_AUTOMATIC_ATTEMPTS = 6;
const MAX_ATTEMPTS = OSH_MAX_AUTOMATIC_ATTEMPTS;

// Capacity per scheduled run (every 5 minutes). Sized from measured zvoove latency (read-only probe from the
// production host, 2026-11-20: candidate GET 62 ms, employee GET 88 ms, OSH GET 189 ms median; a write
// attempt = identity 2 reads + pre-read + POST, about 1 s with the database calls):
//   * at most ATTEMPT_LIMIT write attempts (about 25 s typical), and
//   * at most EXAMINE_LIMIT rows examined (waiting rows cost 2 reads, about 0.2 s each),
// which is roughly 1 zvoove request per second at the very most, far below any rate limit. A larger backlog is
// drained across runs: examined waiting rows rotate to the back (last_checked_at), unexamined rows go first.
// Throughput: 25 attempts x 12 runs = 300 exports per hour (150 applicants with two trainings each).
const ATTEMPT_LIMIT = 25;
const EXAMINE_LIMIT = 50;
const STALE_CLAIM_MINUTES = 10;
/**
 * The scheduler's HTTP call is cut off after 170 s. No new row is started after this much time, so even a slow
 * zvoove (10 s per read timeout) lets the run finish its last row and answer before the cut-off.
 */
export const OSH_RUN_BUDGET_MS = 100_000;
const BUDGET_FOR_RECONCILIATION_MS = 130_000;

export type OshExportBody = {
  oshType: "Safety" | "Health";
  key: string;
  validFrom: string;
  validTo: string;
};

export function buildOshBody(oshType: OshType, key: string, validFrom: string, validTo: string): OshExportBody {
  return { oshType: toZvooveOshType(oshType), key, validFrom, validTo };
}

export function oshRequestFingerprint(employeeId: string, body: OshExportBody): string {
  const canonical = JSON.stringify({
    employeeId,
    oshType: body.oshType,
    key: body.key,
    validFrom: body.validFrom,
    validTo: body.validTo,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

const day = (value: string | null | undefined): string | null => (value ? value.slice(0, 10) : null);

function sameSlot(record: ZvooveEmployeeOshRecord, body: OshExportBody): boolean {
  return record.oshType === body.oshType && record.key === body.key && day(record.validFrom) === body.validFrom;
}

/** Exact match: same type, key, validFrom AND validTo. */
export function isExactOshMatch(record: ZvooveEmployeeOshRecord, body: OshExportBody): boolean {
  return sameSlot(record, body) && day(record.validTo) === body.validTo;
}

export type OshReconcileResult =
  | { outcome: "success"; id: number }
  | { outcome: "reconciliation_required"; reason: "relist_failed" | "duplicate_remote_records" | "conflicting_remote_record" | "not_found_after_rechecks" };

/**
 * Reconciles ONE ambiguous POST (timeout / network error / 5xx: zvoove may or may not have stored the record).
 *
 * zvoove's OSH record id is NOT a usable identity: it is not unique across employees (Safety records of
 * different employees all report id 1) and nothing guarantees that a new record gets a new id. So the written
 * record is recognised by what it says, never by "an id that was not there before":
 *   - always scoped to the verified target employee and to the period's own date (validOn = validFrom);
 *   - EXACT = same type, key, validFrom AND validTo.
 * The caller proved before the POST that this employee held no exact and no same-slot record. An exact record
 * seen now is therefore the record this write created (or an identical one, which is equally proof of the
 * export, exactly as the pre-write adoption already treats it). The id is only read back to store it.
 *
 *   exactly one exact record          -> success (adopt it)
 *   several exact records             -> reconciliation_required (duplicate; a person decides)
 *   same slot, different validTo      -> reconciliation_required (conflict; never adopted)
 *   nothing exact after the rechecks  -> reconciliation_required (zero is NOT proof that nothing was stored)
 *   the read-back itself fails        -> reconciliation_required
 * It only reads; it can never send a second POST.
 */
export async function reconcileOshAfterAmbiguousWrite(
  employeeId: string,
  body: OshExportBody,
  options: { maxRechecks?: number; delayMs?: number } = {},
): Promise<OshReconcileResult> {
  const maxRechecks = options.maxRechecks ?? 3;
  const delayMs = options.delayMs ?? 2000;
  for (let attempt = 0; attempt <= maxRechecks; attempt += 1) {
    if (attempt > 0) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    const current = await getZvooveEmployeeOsh(employeeId, body.validFrom);
    if (!current.success) return { outcome: "reconciliation_required", reason: "relist_failed" };
    const exact = current.records.filter((r) => isExactOshMatch(r, body));
    if (exact.length === 1) return { outcome: "success", id: exact[0].id };
    if (exact.length > 1) return { outcome: "reconciliation_required", reason: "duplicate_remote_records" };
    if (current.records.some((r) => sameSlot(r, body))) {
      return { outcome: "reconciliation_required", reason: "conflicting_remote_record" };
    }
  }
  return { outcome: "reconciliation_required", reason: "not_found_after_rechecks" };
}

export type OshExportSummary =
  | { enabled: false }
  | {
      enabled: true;
      enqueued: number;
      staleSwept: number;
      exported: number;
      adopted: number;
      failed: number;
      reconciliationRequired: number;
      deferredCandidate: number;
      blockedIdentity: number;
      skippedNoMapping: number;
      skippedOther: number;
      reconciled: number;
      /** rows examined / write attempts started / rows that threw (isolated) / stopped by the time budget */
      examined: number;
      attempted: number;
      errors: number;
      stoppedByBudget: boolean;
    };

/** What happened to one ledger row in one pass. The vocabulary of the manual audit (belehrung_osh_manual_events). */
export type OshRowOutcome =
  | "exported"
  | "adopted"
  | "failed"
  | "reconciliation_required"
  | "deferred_candidate"
  | "blocked_identity"
  | "skipped_no_mapping"
  | "skipped_other"
  | "claimed_elsewhere";
export type OshRowResult = { /** a claim was granted (a write attempt started) */ attempted: boolean; outcome: OshRowOutcome };
type ExportOptions = {
  /** Manual retry of a certainly-not-written 'failed' row whose automatic attempts are used up. */
  maxAttempts?: number;
};
type RunSummary = Extract<OshExportSummary, { enabled: true }>;

function codeOf(error: ZvooveError): string {
  return error.status !== undefined ? `${error.code}_${error.status}` : error.code;
}

/**
 * One pass over one ledger row: the ONLY code path that writes an OSH record. The automatic job and the Office
 * manual controls both come through here, so identity verification, the mapping check, the atomic claim, the
 * remote pre-read and the reconciliation rules are identical for both.
 * `attempted` is true once a claim was granted; rows that merely wait or are blocked do not use up a run's
 * write budget.
 */
export async function exportOshRow(row: OshExportRow, summary: RunSummary, options: ExportOptions = {}): Promise<OshRowResult> {
  const mapping = await getValidatedOshMapping(row.training);
  if (mapping === null) {
    summary.skippedNoMapping += 1;
    return { attempted: false, outcome: "skipped_no_mapping" };
  }
  if (mapping === "error") {
    summary.skippedOther += 1;
    return { attempted: false, outcome: "skipped_other" };
  }

  const target = await resolveVerifiedEmployee(row.applicantId);
  if (target.kind === "deferred") {
    // The identity verified (it is a candidate): an earlier block no longer applies.
    if (row.blockReason) await clearOshBlock(row.id);
    summary.deferredCandidate += 1;
    return { attempted: false, outcome: "deferred_candidate" };
  }
  if (target.kind === "blocked") {
    // Identity cannot be established: no claim, no write. The row stays pending (nothing is lost) and is
    // reported with a closed reason only.
    console.error("osh_export_identity_blocked", { reason: target.reason });
    await noteOshBlock(row.id, target.reason);
    summary.blockedIdentity += 1;
    return { attempted: false, outcome: "blocked_identity" };
  }
  if (target.kind === "unavailable") {
    summary.skippedOther += 1;
    return { attempted: false, outcome: "skipped_other" };
  }
  if (row.blockReason) await clearOshBlock(row.id);
  // The cached zvoove link is deliberately NOT updated here: its resource_type decides where the receipt and
  // document exports start their identity lookup, and only their own claim-fenced Office flow may change it.

  const body = buildOshBody(mapping.oshType, mapping.key, row.validFrom, row.validTo);
  const claim = await claimOshExport({
    exportId: row.id,
    oshType: mapping.oshType,
    oshKey: mapping.key,
    zvooveEmployeeId: target.id,
    requestFingerprint: oshRequestFingerprint(target.id, body),
    maxAttempts: options.maxAttempts ?? MAX_ATTEMPTS,
  });
  if (claim === null) {
    // Another worker (or the timer) holds or finished the row: nothing was written here.
    return { attempted: false, outcome: "claimed_elsewhere" };
  }
  if (claim === "error") {
    summary.skippedOther += 1;
    return { attempted: false, outcome: "skipped_other" };
  }
  let outcome: OshRowOutcome = "skipped_other";
  const token = claim.claimToken;
  const fail = async (status: "failed" | "reconciliation_required", errorCode: string) => {
    await failOshExport({ exportId: row.id, claimToken: token, status, errorCode });
    outcome = status;
    if (status === "failed") summary.failed += 1;
    else summary.reconciliationRequired += 1;
  };
  const finalize = async (zvooveOshId: number, adopted: boolean) => {
    // If recording fails the claim goes stale and the sweep turns it into reconciliation_required, which
    // then auto-resolves on the exact match: a recording failure can never cause a second POST.
    const ok = await finalizeOshExport({ exportId: row.id, claimToken: token, zvooveOshId });
    if (!ok) summary.skippedOther += 1;
    else if (adopted) {
      summary.adopted += 1;
      outcome = "adopted";
    } else {
      summary.exported += 1;
      outcome = "exported";
    }
  };

  // Duplicate prevention: read what zvoove already holds for this period before writing anything.
  const before = await getZvooveEmployeeOsh(target.id, body.validFrom);
  if (!before.success) {
    // Nothing was written: retryable.
    await fail("failed", `preread_${codeOf(before.error)}`);
    return { attempted: true, outcome };
  }
  const exact = before.records.filter((r) => isExactOshMatch(r, body));
  if (exact.length === 1) {
    await finalize(exact[0].id, true);
    return { attempted: true, outcome };
  }
  if (exact.length > 1) {
    await fail("reconciliation_required", "duplicate_remote_records");
    return { attempted: true, outcome };
  }
  if (before.records.some((r) => sameSlot(r, body))) {
    // Same type/key/validFrom with another validTo: writing would create a conflicting record.
    await fail("reconciliation_required", "conflicting_remote_record");
    return { attempted: true, outcome };
  }

  const post = await zvoovePostJson(`/temp-staffing-de/v1/employees/${target.id}/osh`, [body]);
  if (post.success) {
    const ids = Array.isArray(post.data) ? post.data : null;
    if (ids && ids.length === 1 && typeof ids[0] === "number" && Number.isInteger(ids[0])) {
      await finalize(ids[0], false);
    } else {
      // The write happened but the response does not identify it: never retried.
      await fail("reconciliation_required", "unexpected_post_response");
    }
    return { attempted: true, outcome };
  }
  if (!isAmbiguousZvooveError(post.error)) {
    // Rejected before persisting (401/403/404/429/400/413/415/422/config): safe to retry later.
    await fail("failed", `post_${codeOf(post.error)}`);
    return { attempted: true, outcome };
  }

  const reconciled = await reconcileOshAfterAmbiguousWrite(target.id, body);
  if (reconciled.outcome === "success") {
    await finalize(reconciled.id, false);
  } else {
    await fail("reconciliation_required", "ambiguous_write");
  }
  return { attempted: true, outcome };
}

/**
 * Reconciles ONE reconciliation_required row: it resolves ONLY when the employee's remote OSH records hold
 * exactly one exact match (the write did happen). Read-only toward zvoove; it can never send anything.
 */
export async function reconcileOshRow(row: OshExportRow): Promise<"reconciled" | "unchanged"> {
  if (!row.zvooveEmployeeId || !row.oshType || !row.oshKey) return "unchanged";
  const body = buildOshBody(row.oshType, row.oshKey, row.validFrom, row.validTo);
  const current = await getZvooveEmployeeOsh(row.zvooveEmployeeId, body.validFrom);
  if (!current.success) return "unchanged";
  const exact = current.records.filter((r) => isExactOshMatch(r, body));
  if (exact.length !== 1) return "unchanged";
  return (await finalizeOshExport({ exportId: row.id, claimToken: null, zvooveOshId: exact[0].id })) ? "reconciled" : "unchanged";
}

/** Reconciliation sweep of the automatic job. */
async function reconcileStored(summary: RunSummary, startedAt: number): Promise<void> {
  const rows = await listReconciliationOshExports(ATTEMPT_LIMIT);
  if (rows === "error") return;
  for (const row of rows) {
    if (Date.now() - startedAt >= BUDGET_FOR_RECONCILIATION_MS) {
      summary.stoppedByBudget = true;
      return;
    }
    try {
      if ((await reconcileOshRow(row)) === "reconciled") summary.reconciled += 1;
    } catch {
      summary.errors += 1;
    }
  }
}

export function newOshRunSummary(): RunSummary {
  return {
    enabled: true,
    enqueued: 0,
    staleSwept: 0,
    exported: 0,
    adopted: 0,
    failed: 0,
    reconciliationRequired: 0,
    deferredCandidate: 0,
    blockedIdentity: 0,
    skippedNoMapping: 0,
    skippedOther: 0,
    reconciled: 0,
    examined: 0,
    attempted: 0,
    errors: 0,
    stoppedByBudget: false,
  };
}

export type OshRunOptions = {
  /** Smaller limits for the run triggered right after a completion; the scheduled run uses the defaults. */
  attemptLimit?: number;
  examineLimit?: number;
  budgetMs?: number;
};

export async function runBelehrungOshExport(options: OshRunOptions = {}): Promise<OshExportSummary> {
  if (!isBelehrungOshExportEnabled()) return { enabled: false };

  const startedAt = Date.now();
  const attemptLimit = options.attemptLimit ?? ATTEMPT_LIMIT;
  const examineLimit = options.examineLimit ?? EXAMINE_LIMIT;
  const budgetMs = options.budgetMs ?? OSH_RUN_BUDGET_MS;
  const summary = newOshRunSummary();

  const enqueued = await enqueueOshExports();
  if (enqueued !== "error") summary.enqueued = enqueued;
  const swept = await sweepStaleOshExports(STALE_CLAIM_MINUTES);
  if (swept !== "error") summary.staleSwept = swept;

  const rows = await listClaimableOshExports(MAX_ATTEMPTS, examineLimit);
  if (rows !== "error") {
    const waiting: string[] = [];
    for (const row of rows) {
      if (summary.attempted >= attemptLimit) break;
      if (Date.now() - startedAt >= budgetMs) {
        summary.stoppedByBudget = true;
        break;
      }
      summary.examined += 1;
      // One row can never stop the others: an unexpected error is counted and the run continues. (A write that
      // was claimed and then threw becomes a stale claim, which the sweep turns into reconciliation_required.)
      let result: OshRowResult = { attempted: false, outcome: "skipped_other" };
      try {
        result = await exportOshRow(row, summary);
      } catch {
        console.error("osh_export_row_unexpected_error");
        summary.errors += 1;
      }
      if (result.attempted) summary.attempted += 1;
      else if (result.outcome !== "claimed_elsewhere") waiting.push(row.id);
    }
    await markOshChecked(waiting);
  }
  await reconcileStored(summary, startedAt);
  return summary;
}
