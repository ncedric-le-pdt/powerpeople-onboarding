import "server-only";
import { createHash } from "node:crypto";
import { isAmbiguousZvooveError, type ZvooveError } from "../errors";
import { zvoovePostJson } from "../http-client";
import { getZvooveEmployeeOsh } from "../osh-service";
import { resolveZvooveResource } from "../resource-resolver";
import { toZvooveOshType, type OshType, type ZvooveEmployeeOshRecord } from "../schemas/osh";
import { reconcileAmbiguousWrite } from "./ambiguous-write";
import { isBelehrungOshExportEnabled } from "./osh-export-gate";
import {
  claimOshExport,
  enqueueOshExports,
  failOshExport,
  finalizeOshExport,
  getApplicantZvooveLink,
  listClaimableOshExports,
  listReconciliationOshExports,
  sweepStaleOshExports,
  type OshExportRow,
} from "./osh-export-rpc";
import { getValidatedOshMapping } from "./osh-mapping";

// BEL-P5: exports a submitted Belehrung's pass date / renewal date to the zvoove employee OSH record
// (POST /temp-staffing-de/v1/employees/{id}/osh). Safety rules, in order of importance:
//   * gated OFF by default (BELEHRUNGEN_OSH_EXPORT_ENABLED); with the gate off nothing runs;
//   * only for a training with a VALIDATED mapping (belehrung_osh_mappings, empty by default);
//   * only for a zvoove EMPLOYEE (OSH is employee-only); a still-candidate applicant waits;
//   * no DELETE and no idempotency key exist, so before any POST the employee's OSH records are read and
//     an existing identical record is adopted instead of written again;
//   * an uncertain POST outcome is reconciled by exact match only and otherwise stays
//     reconciliation_required forever, never re-sent;
//   * NO file and NO notes are sent (business decision pending).

const MAX_ATTEMPTS = 5;
const BATCH_LIMIT = 25;
const STALE_CLAIM_MINUTES = 10;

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
      skippedNoMapping: number;
      skippedOther: number;
      reconciled: number;
    };

type EmployeeTarget = { kind: "employee"; id: string } | { kind: "deferred" } | { kind: "unavailable" };

async function resolveEmployee(applicantId: string): Promise<EmployeeTarget> {
  const link = await getApplicantZvooveLink(applicantId);
  if (link === "error" || link === null) return { kind: "unavailable" };
  if (link.resourceType === "employee" && link.resourceId) return { kind: "employee", id: link.resourceId };
  if (!link.resourceId) return { kind: "deferred" };
  // The cached type may be stale (a candidate converted to an employee): one read-only lookup.
  const resolved = await resolveZvooveResource(link.resourceId);
  if (!resolved.success) return { kind: "unavailable" };
  if (resolved.resource.found && resolved.resource.resourceType === "employee") {
    return { kind: "employee", id: resolved.resource.resourceId };
  }
  return { kind: "deferred" };
}

function codeOf(error: ZvooveError): string {
  return error.status !== undefined ? `${error.code}_${error.status}` : error.code;
}

async function exportOne(row: OshExportRow, summary: Extract<OshExportSummary, { enabled: true }>): Promise<void> {
  const mapping = await getValidatedOshMapping(row.training);
  if (mapping === null) {
    summary.skippedNoMapping += 1;
    return;
  }
  if (mapping === "error") {
    summary.skippedOther += 1;
    return;
  }

  const target = await resolveEmployee(row.applicantId);
  if (target.kind === "deferred") {
    summary.deferredCandidate += 1;
    return;
  }
  if (target.kind === "unavailable") {
    summary.skippedOther += 1;
    return;
  }

  const body = buildOshBody(mapping.oshType, mapping.key, row.validFrom, row.validTo);
  const claim = await claimOshExport({
    exportId: row.id,
    oshType: mapping.oshType,
    oshKey: mapping.key,
    zvooveEmployeeId: target.id,
    requestFingerprint: oshRequestFingerprint(target.id, body),
    maxAttempts: MAX_ATTEMPTS,
  });
  if (claim === null || claim === "error") {
    summary.skippedOther += 1;
    return;
  }
  const token = claim.claimToken;
  const fail = async (status: "failed" | "reconciliation_required", errorCode: string) => {
    await failOshExport({ exportId: row.id, claimToken: token, status, errorCode });
    if (status === "failed") summary.failed += 1;
    else summary.reconciliationRequired += 1;
  };
  const finalize = async (zvooveOshId: number, adopted: boolean) => {
    // If recording fails the claim goes stale and the sweep turns it into reconciliation_required, which
    // then auto-resolves on the exact match: a recording failure can never cause a second POST.
    const ok = await finalizeOshExport({ exportId: row.id, claimToken: token, zvooveOshId });
    if (!ok) summary.skippedOther += 1;
    else if (adopted) summary.adopted += 1;
    else summary.exported += 1;
  };

  // Duplicate prevention: read what zvoove already holds for this period before writing anything.
  const before = await getZvooveEmployeeOsh(target.id, body.validFrom);
  if (!before.success) {
    // Nothing was written: retryable.
    await fail("failed", `preread_${codeOf(before.error)}`);
    return;
  }
  const exact = before.records.filter((r) => isExactOshMatch(r, body));
  if (exact.length === 1) {
    await finalize(exact[0].id, true);
    return;
  }
  if (exact.length > 1) {
    await fail("reconciliation_required", "duplicate_remote_records");
    return;
  }
  if (before.records.some((r) => sameSlot(r, body))) {
    // Same type/key/validFrom with another validTo: writing would create a conflicting record.
    await fail("reconciliation_required", "conflicting_remote_record");
    return;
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
    return;
  }
  if (!isAmbiguousZvooveError(post.error)) {
    // Rejected before persisting (401/403/404/429/400/413/415/422/config): safe to retry later.
    await fail("failed", `post_${codeOf(post.error)}`);
    return;
  }

  const reconciled = await reconcileAmbiguousWrite<ZvooveEmployeeOshRecord, number>({
    before: before.records,
    keyOf: (r) => String(r.id),
    listCurrent: async () => {
      const current = await getZvooveEmployeeOsh(target.id, body.validFrom);
      return current.success ? current.records : null;
    },
    verify: async (r) => isExactOshMatch(r, body),
    identityOf: (r) => r.id,
  });
  if (reconciled.outcome === "success") {
    await finalize(reconciled.identity, false);
  } else {
    await fail("reconciliation_required", "ambiguous_write");
  }
}

/** Reconciliation sweep: a reconciliation_required row resolves ONLY on exactly one exact remote match. */
async function reconcileStored(summary: Extract<OshExportSummary, { enabled: true }>): Promise<void> {
  const rows = await listReconciliationOshExports(BATCH_LIMIT);
  if (rows === "error") return;
  for (const row of rows) {
    if (!row.zvooveEmployeeId || !row.oshType || !row.oshKey) continue;
    const body = buildOshBody(row.oshType, row.oshKey, row.validFrom, row.validTo);
    const current = await getZvooveEmployeeOsh(row.zvooveEmployeeId, body.validFrom);
    if (!current.success) continue;
    const exact = current.records.filter((r) => isExactOshMatch(r, body));
    if (exact.length !== 1) continue;
    if (await finalizeOshExport({ exportId: row.id, claimToken: null, zvooveOshId: exact[0].id })) {
      summary.reconciled += 1;
    }
  }
}

export async function runBelehrungOshExport(): Promise<OshExportSummary> {
  if (!isBelehrungOshExportEnabled()) return { enabled: false };

  const summary: Extract<OshExportSummary, { enabled: true }> = {
    enabled: true,
    enqueued: 0,
    staleSwept: 0,
    exported: 0,
    adopted: 0,
    failed: 0,
    reconciliationRequired: 0,
    deferredCandidate: 0,
    skippedNoMapping: 0,
    skippedOther: 0,
    reconciled: 0,
  };

  const enqueued = await enqueueOshExports();
  if (enqueued !== "error") summary.enqueued = enqueued;
  const swept = await sweepStaleOshExports(STALE_CLAIM_MINUTES);
  if (swept !== "error") summary.staleSwept = swept;

  const rows = await listClaimableOshExports(MAX_ATTEMPTS, BATCH_LIMIT);
  if (rows !== "error") {
    for (const row of rows) {
      await exportOne(row, summary);
    }
  }
  await reconcileStored(summary);
  return summary;
}
