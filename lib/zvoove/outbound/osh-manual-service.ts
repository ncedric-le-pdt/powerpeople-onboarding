import "server-only";
import { randomUUID } from "node:crypto";
import { isBelehrungOshExportEnabled } from "./osh-export-gate";
import {
  exportOshRow,
  newOshRunSummary,
  OSH_MAX_AUTOMATIC_ATTEMPTS,
  reconcileOshRow,
  type OshRowOutcome,
} from "./osh-export-service";
import {
  authorizeOshExportIds,
  listOfficeOshExports,
  listOshExportsByIds,
  recordOshManualEvent,
  type OshBlockReason,
  type OshExportRow,
  type OshManualAction,
} from "./osh-export-rpc";
import { getValidatedOshMapping, type BelehrungTraining } from "./osh-mapping";
import { resolveVerifiedEmployee } from "./verified-employee-resolver";
import { MANUAL_OSH_MAX, type ManualOshState } from "@/lib/office/belehrung-osh-manual-types";

// Package 3 / PR C: Office manual and batch controls for the zvoove OSH export.
//
// There is deliberately NO second writer here. Every write goes through exportOshRow (osh-export-service.ts):
// the same identity verification, mapping check, atomic claim, remote pre-read and reconciliation as the
// 15-minute job. This module only (a) decides, per record, what a manual request may do, (b) enforces the
// branch, the gate and the explicit confirmation, (c) reports one outcome per record, and (d) audits it.
//
// Rules, in order of importance:
//   * a record is only ever reachable through the branch's own confirmed exports (database-enforced);
//   * the export gate (BELEHRUNGEN_OSH_EXPORT_ENABLED) governs manual runs exactly as it governs the timer;
//   * a reconciliation_required record is NEVER re-sent: the only manual action is a read-only reconcile that
//     resolves it when exactly one exact remote record exists;
//   * the verified-employee requirement cannot be bypassed: identity is verified live inside exportOshRow;
//   * exported and in-flight records are never touched;
//   * nothing is retried automatically on an uncertain outcome (that stays reconciliation_required).

/** Most records one manual request may contain (each costs several live zvoove reads). */
export const OSH_MANUAL_MAX = MANUAL_OSH_MAX;

export type { ManualOshState };

export type ManualOshPreviewRow = {
  exportId: string;
  training: BelehrungTraining | null;
  state: ManualOshState;
  /** Closed reason when state is blocked_identity. */
  blockReason: OshBlockReason | null;
  /** The automatic attempts are used up: a manual run is the only way to try again. */
  automaticAttemptsExhausted: boolean;
};

export type ManualOshPreview = { gateOpen: boolean; rows: ManualOshPreviewRow[] };

export type ManualOshRowResult = {
  exportId: string;
  training: BelehrungTraining | null;
  action: OshManualAction | null;
  outcome: OshRowOutcome | "reconciled" | "unchanged" | "not_eligible" | "not_found";
  audited: boolean;
};

export type ManualOshResult =
  | { status: "done"; batchId: string; results: ManualOshRowResult[] }
  | { status: "gate_closed" }
  | { status: "invalid_request" }
  | { status: "error" };

type Loaded = { row: OshExportRow | null; id: string };

async function loadAuthorized(branch: string, ids: string[]): Promise<Loaded[] | "error"> {
  const allowed = await authorizeOshExportIds(branch, ids);
  if (allowed === "error") return "error";
  const rows = await listOshExportsByIds([...allowed]);
  if (rows === "error") return "error";
  const byId = new Map(rows.map((r) => [r.id, r]));
  // Order and cardinality follow the request; an id the branch may not see is simply "not found".
  return ids.map((id) => ({ id, row: allowed.has(id) ? byId.get(id) ?? null : null }));
}

function validIds(ids: string[]): string[] | null {
  const unique = Array.from(new Set(ids.map((i) => i.toLowerCase())));
  if (unique.length === 0 || unique.length > OSH_MANUAL_MAX) return null;
  return unique;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Read-only: what a manual run WOULD do with each record, and why not. Writes nothing, sends nothing. */
export async function previewManualOshExport(branch: string, exportIds: string[]): Promise<ManualOshPreview | "invalid_request" | "error"> {
  const ids = validIds(exportIds);
  if (!ids || !ids.every((i) => UUID.test(i))) return "invalid_request";
  const loaded = await loadAuthorized(branch, ids);
  if (loaded === "error") return "error";

  const rows: ManualOshPreviewRow[] = [];
  for (const { id, row } of loaded) {
    const base = { exportId: id, training: row?.training ?? null, blockReason: null, automaticAttemptsExhausted: false };
    if (!row) {
      rows.push({ ...base, state: "not_found" });
      continue;
    }
    if (row.status === "exported") rows.push({ ...base, state: "exported" });
    else if (row.status === "in_flight") rows.push({ ...base, state: "in_flight" });
    else if (row.status === "manually_resolved") rows.push({ ...base, state: "manually_resolved" });
    else if (row.status === "reconciliation_required") rows.push({ ...base, state: "reconcile" });
    else {
      const exhausted = row.status === "failed" && row.attempts >= OSH_MAX_AUTOMATIC_ATTEMPTS;
      const mapping = await getValidatedOshMapping(row.training);
      if (mapping === null || mapping === "error") {
        rows.push({ ...base, state: "no_mapping", automaticAttemptsExhausted: exhausted });
        continue;
      }
      const target = await resolveVerifiedEmployee(row.applicantId);
      if (target.kind === "employee") rows.push({ ...base, state: "eligible", automaticAttemptsExhausted: exhausted });
      else if (target.kind === "deferred") rows.push({ ...base, state: "waiting_for_employee", automaticAttemptsExhausted: exhausted });
      else if (target.kind === "blocked") rows.push({ ...base, state: "blocked_identity", blockReason: target.reason, automaticAttemptsExhausted: exhausted });
      else rows.push({ ...base, state: "identity_unavailable", automaticAttemptsExhausted: exhausted });
    }
  }
  return { gateOpen: isBelehrungOshExportEnabled(), rows };
}

/**
 * Executes the manual request. `confirmed` must be the literal true (the explicit confirmation step of the UI);
 * eligibility is re-evaluated here from the live ledger, never taken from an earlier preview.
 */
export async function executeManualOshExport(input: {
  branch: string;
  actorUserId: string;
  exportIds: string[];
  confirmed: boolean;
}): Promise<ManualOshResult> {
  if (input.confirmed !== true) return { status: "invalid_request" };
  const ids = validIds(input.exportIds);
  if (!ids || !ids.every((i) => UUID.test(i))) return { status: "invalid_request" };
  // The gate governs manual runs exactly as it governs the timer: closed = nothing is read from or sent to zvoove.
  if (!isBelehrungOshExportEnabled()) return { status: "gate_closed" };

  const loaded = await loadAuthorized(input.branch, ids);
  if (loaded === "error") return { status: "error" };

  const batchId = randomUUID();
  const summary = newOshRunSummary();
  const results: ManualOshRowResult[] = [];

  for (const { id, row } of loaded) {
    if (!row) {
      results.push({ exportId: id, training: null, action: null, outcome: "not_found", audited: false });
      continue;
    }
    let action: OshManualAction = "export";
    let outcome: ManualOshRowResult["outcome"];
    if (row.status === "exported" || row.status === "in_flight" || row.status === "manually_resolved") {
      outcome = "not_eligible";
    } else if (row.status === "reconciliation_required") {
      // Never re-sent: a read-only comparison with zvoove is the only manual action.
      action = "reconcile";
      outcome = await reconcileOshRow(row);
    } else {
      // pending, or failed (a failed row certainly was not written, so a manual retry beyond the automatic
      // attempt limit is safe; the claim, the pre-read and the duplicate rules still apply in full).
      outcome = (await exportOshRow(row, summary, { maxAttempts: Math.max(OSH_MAX_AUTOMATIC_ATTEMPTS, row.attempts + 1) })).outcome;
    }
    const audited = await recordOshManualEvent({
      batchId,
      exportId: row.id,
      branch: input.branch,
      actorOfficeUserId: input.actorUserId,
      action,
      outcome,
    });
    results.push({ exportId: row.id, training: row.training, action, outcome, audited });
  }
  return { status: "done", batchId, results };
}

/** The branch's records that still need attention, for the batch view. */
export { listOfficeOshExports };
