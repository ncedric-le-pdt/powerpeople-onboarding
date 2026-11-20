import "server-only";
import { createHash } from "node:crypto";
import { checkCompletionIdentity, getCompletionExportRef, loadVerifiedCompletionBytes, type CompletionExportRef } from "@/lib/belehrungen/completion/export-interface";
import type { PersonalnummerSource } from "@/lib/zvoove/personalnummer-source";
import { getZvooveEmployeeIdentityCore } from "./full-fetch";
import { transferTimeoutMs } from "../transfer-timeout";
import { exportDocumentToEmployee } from "./employee-document-adapter";
import { readAllEmployeeDocumentEntries, type EmployeeDocumentListEntry } from "./employee-document-list";
import { readbackMatches } from "./document-readback";
import { exceedsExportLimit } from "./export-size-limit";
import { isBelehrungPeExportEnabled, PE_CATEGORY_PATTERN } from "./pe-export-gate";
import {
  claimPeExport,
  enqueuePeExports,
  failPeExport,
  finalizePeExport,
  getPePolicy,
  listClaimablePeExports,
  listReconciliationPeExports,
  noteBlockPeExport,
  sweepStalePeExports,
  type PeBlockReason,
  type PeDestinationKind,
  type PeExportRow,
} from "./pe-export-rpc";
import { resolveVerifiedEmployee } from "./verified-employee-resolver";

// BEL-P9: uploads the finalized, immutable Belehrungsnachweis PDF to the employee's zvoove file store
// (POST /temp-staffing-de/v1/employees/{id}/files, the existing employee upload adapter). Independent of the
// OSH date export (BEL-P5): own ledger, own state, own retries, own audit trail. Safety rules:
//   * gated OFF by default (BELEHRUNGEN_PE_EXPORT_ENABLED) AND blocked until the audited policy holds both a
//     go-live cutoff and an approved destination category (never defaulted, never guessed);
//   * only documents finalized and submitted at or after the cutoff are ever enqueued: no backfill;
//   * only a finalized document whose stored bytes equal the recorded SHA-256 and size;
//   * only for a zvoove EMPLOYEE verified by the shared resolver (the stored Personalnummer is checked against
//     the LIVE record, the cached type is never trusted) whose identity also matches the one printed in the
//     PDF; a candidate waits, an identity mismatch or an unresolved candidate-to-employee transition blocks;
//   * ONE destination, chosen by the owner and audited (kind 'pe' or 'si' + zvoove document category): the
//     documented employee upload cannot target an existing Kontakt, so the destination is classification by
//     category only. The claim snapshots (kind, category) on the row; an uncertain upload is reconciled
//     against that same destination only and is never re-sent anywhere, and nothing here switches kind;
//   * the employee's COMPLETE document list is read before any upload (all pages, fail closed); a byte-identical
//     copy is adopted instead of uploaded again;
//   * after the upload the file is read back and its SHA-256 compared; an uncertain outcome is reconciled
//     before anything else and otherwise stays reconciliation_required, never re-sent;
//   * ValidFrom/ValidTo are NOT sent (their document-specific meaning is unconfirmed).

const MAX_ATTEMPTS = 5;
const BATCH_LIMIT = 5;
const STALE_CLAIM_MINUTES = 10;
/** Stop starting new documents after this long, so one run stays inside the scheduler's request time. */
const RUN_BUDGET_MS = 90_000;
const MAX_NAME_CANDIDATES = 5;
const MIME_PDF = "application/pdf";

const berlinParts = (iso: string) => {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
  return parts; // YYYY-MM-DD
};

/** The documented optional multipart fields: category (approved), description, creation date. No ValidFrom/ValidTo. */
export function buildPeUploadFields(input: { categoryId: string; submittedAt: string }): Record<string, string> {
  const day = berlinParts(input.submittedAt);
  const [year, month, date] = day.split("-");
  return {
    DocumentCategoryId: input.categoryId,
    Description: `Belehrungsnachweis (Sicherheitsbelehrung, Folgebelehrung Infektionsschutz) vom ${date}.${month}.${year}`,
    CreatedAt: `${day}T00:00:00`,
  };
}

export function peRequestFingerprint(input: {
  employeeId: string;
  pdfSha256: string;
  destinationKind: PeDestinationKind;
  categoryId: string;
  filename: string;
}): string {
  return createHash("sha256")
    .update(JSON.stringify({
        employeeId: input.employeeId,
        pdfSha256: input.pdfSha256,
        destinationKind: input.destinationKind,
        categoryId: input.categoryId,
        filename: input.filename,
      }))
    .digest("hex");
}

export type PeExportSummary =
  | { enabled: false }
  | { enabled: true; blocked: "policy_unreadable" | "no_cutoff" | "no_destination" }
  | {
      enabled: true;
      blocked?: undefined;
      enqueued: number;
      staleSwept: number;
      exported: number;
      adopted: number;
      failed: number;
      reconciliationRequired: number;
      deferredCandidate: number;
      blockedIdentity: number;
      blockedOther: number;
      skippedOther: number;
      reconciled: number;
    };

type Summary = Extract<PeExportSummary, { enabled: true; blocked?: undefined }>;
type IdentityVerdict = { ok: true } | { ok: false; reason: PeBlockReason } | { ok: false; reason: null };

/**
 * Verifies, against the LIVE zvoove employee, that the person this PDF names is the employee we would upload
 * to. Only the database's `match` permits anything; a candidate-id Personalnummer that is now a payroll number
 * needs recorded transition evidence, which does not exist yet, so it blocks.
 */
async function verifyIdentity(ref: CompletionExportRef, employeeId: string): Promise<IdentityVerdict> {
  const live = await getZvooveEmployeeIdentityCore(employeeId);
  if (!live.success) return { ok: false, reason: null }; // the read failed: retry later, nothing recorded
  if (String(live.identity.id) !== employeeId) return { ok: false, reason: "employee_unresolved" };
  const payroll = live.identity.externalPayrollEmployeeNumber;
  const attempts: { personalnummer: string; source: PersonalnummerSource }[] = [];
  if (ref.personalnummerSource === "candidate_id") {
    attempts.push({ personalnummer: String(live.identity.id), source: "candidate_id" });
    if (payroll !== null && payroll !== undefined) attempts.push({ personalnummer: String(payroll), source: "external_payroll_employee_number" });
  } else if (ref.personalnummerSource === "external_payroll_employee_number") {
    if (payroll === null || payroll === undefined) return { ok: false, reason: "identity_unavailable" };
    attempts.push({ personalnummer: String(payroll), source: "external_payroll_employee_number" });
  } else {
    return { ok: false, reason: "identity_not_recorded" };
  }
  let reason: PeBlockReason = "identity_not_matching";
  for (const attempt of attempts) {
    const check = await checkCompletionIdentity(ref.documentId, attempt);
    if (check === "error") return { ok: false, reason: null };
    if (check === "match") return { ok: true };
    if (check === "transition_evidence_required") reason = "identity_transition_evidence_required";
    else if (check === "not_recorded") reason = "identity_not_recorded";
  }
  return { ok: false, reason };
}

type RemoteCopy =
  | { kind: "none" }
  | { kind: "found"; contactId: number; contactDbId: number }
  | { kind: "conflict"; code: "duplicate_remote_files" | "name_collision_content_differs" }
  | { kind: "unknown"; code: string };

/**
 * Looks for a byte-identical copy among the documents of the COMPLETE employee list whose reported file name
 * equals ours. The name carries the first 8 hex characters of the SHA-256, so the candidates are few even when
 * the employee has hundreds of documents; every candidate's content is read and hashed. No copy by that name =
 * none (the first upload; the adapter's own before/after listing guards the upload itself).
 */
async function findRemoteCopy(entries: EmployeeDocumentListEntry[], filename: string, sha256: string, bytes: number): Promise<RemoteCopy> {
  const candidates = entries.filter((e) => e.fileName === filename);
  if (candidates.length === 0) return { kind: "none" };
  if (candidates.length > MAX_NAME_CANDIDATES) return { kind: "conflict", code: "duplicate_remote_files" };
  const matches: EmployeeDocumentListEntry[] = [];
  for (const candidate of candidates) {
    const read = await readbackMatches(candidate.contactId, candidate.contactDbId, sha256, transferTimeoutMs(bytes));
    if (read.match === null) return { kind: "unknown", code: "preread_content_unreadable" };
    if (read.match) matches.push(candidate);
  }
  if (matches.length === 1) return { kind: "found", contactId: matches[0].contactId, contactDbId: matches[0].contactDbId };
  if (matches.length > 1) return { kind: "conflict", code: "duplicate_remote_files" };
  return { kind: "conflict", code: "name_collision_content_differs" };
}

async function exportOne(row: PeExportRow, destination: { kind: PeDestinationKind; categoryId: string }, summary: Summary): Promise<void> {
  const categoryId = destination.categoryId;
  const ref = await getCompletionExportRef(row.documentId);
  if (ref === null || ref === "error" || ref.status !== "finalized" || !ref.pdfSha256 || !ref.byteSize || !ref.exportFilename) {
    summary.skippedOther += 1;
    return;
  }
  if (ref.identityBasis !== "recorded") {
    await noteBlockPeExport(row.id, "identity_not_recorded");
    summary.blockedIdentity += 1;
    return;
  }

  const target = await resolveVerifiedEmployee(row.applicantId);
  if (target.kind === "deferred") {
    await noteBlockPeExport(row.id, null);
    summary.deferredCandidate += 1;
    return;
  }
  if (target.kind === "blocked") {
    // The live record does not prove this applicant (mismatch, unverified, name only, not found): no claim,
    // no read of the employee's documents, no upload. The row stays pending with the closed reason.
    await noteBlockPeExport(row.id, target.reason);
    summary.blockedIdentity += 1;
    return;
  }
  if (target.kind === "unavailable") {
    summary.skippedOther += 1;
    return;
  }

  const verdict = await verifyIdentity(ref, target.id);
  if (!verdict.ok) {
    if (verdict.reason === null) {
      summary.skippedOther += 1;
    } else {
      await noteBlockPeExport(row.id, verdict.reason);
      if (verdict.reason === "employee_unresolved") summary.blockedOther += 1;
      else summary.blockedIdentity += 1;
    }
    return;
  }

  const loaded = await loadVerifiedCompletionBytes(row.documentId);
  if (loaded.status !== "ok" || loaded.sha256 !== ref.pdfSha256) {
    await noteBlockPeExport(row.id, "document_unreadable");
    summary.blockedOther += 1;
    return;
  }
  if (exceedsExportLimit(loaded.bytes.length)) {
    await noteBlockPeExport(row.id, "file_too_large");
    summary.blockedOther += 1;
    return;
  }

  const filename = ref.exportFilename;
  const claim = await claimPeExport({
    exportId: row.id,
    zvooveEmployeeId: target.id,
    destinationKind: destination.kind,
    categoryId,
    pdfSha256: loaded.sha256,
    byteSize: loaded.byteSize,
    requestFingerprint: peRequestFingerprint({ employeeId: target.id, pdfSha256: loaded.sha256, destinationKind: destination.kind, categoryId, filename }),
    maxAttempts: MAX_ATTEMPTS,
  });
  if (claim === null || claim === "error") {
    summary.skippedOther += 1;
    return;
  }
  const token = claim.claimToken;
  const fail = async (status: "failed" | "reconciliation_required", errorCode: string, ids?: { contactId: number; contactDbId: number }) => {
    await failPeExport({ exportId: row.id, claimToken: token, status, errorCode, ...(ids ?? {}) });
    if (status === "failed") summary.failed += 1;
    else summary.reconciliationRequired += 1;
  };
  const finalize = async (contactId: number, contactDbId: number, adopted: boolean) => {
    // If recording fails the claim goes stale and the sweep turns it into reconciliation_required, which then
    // auto-resolves on the byte-identical copy: a recording failure can never cause a second upload.
    const ok = await finalizePeExport({ exportId: row.id, claimToken: token, contactId, contactDbId });
    if (!ok) summary.skippedOther += 1;
    else if (adopted) summary.adopted += 1;
    else summary.exported += 1;
  };

  // Duplicate prevention: the complete document list, then every same-named candidate's content.
  const list = await readAllEmployeeDocumentEntries(target.id);
  if (!list.ok) {
    await fail("failed", `preread_list_${list.failure.listIssue ?? list.failure.errorCode ?? "failed"}`);
    return;
  }
  const copy = await findRemoteCopy(list.data, filename, loaded.sha256, loaded.byteSize);
  if (copy.kind === "found") {
    await finalize(copy.contactId, copy.contactDbId, true);
    return;
  }
  if (copy.kind === "conflict") {
    await fail("reconciliation_required", copy.code);
    return;
  }
  if (copy.kind === "unknown") {
    await fail("failed", copy.code);
    return;
  }

  const result = await exportDocumentToEmployee({
    employeeResourceId: target.id,
    fileBuffer: loaded.bytes,
    filename,
    mimeType: MIME_PDF,
    expectedSha256: loaded.sha256,
    fields: buildPeUploadFields({ categoryId, submittedAt: ref.submittedAt }),
    correlation: { documentType: "belehrung_completion" },
  });
  if (result.outcome === "success") {
    await finalize(result.zvooveContactId, result.zvooveContactDbId, false);
    return;
  }
  const code = [result.failureStage, result.errorCode, result.errorHttpStatus].filter((p) => p !== undefined).join("_");
  if (result.outcome === "failed") {
    await fail("failed", code);
    return;
  }
  await fail(
    "reconciliation_required",
    code,
    result.zvooveContactId !== undefined && result.zvooveContactDbId !== undefined
      ? { contactId: result.zvooveContactId, contactDbId: result.zvooveContactDbId }
      : undefined,
  );
}

/**
 * Reconciliation sweep: a reconciliation_required row resolves ONLY on exactly one byte-identical remote file.
 * It works from the row's own snapshot (employee, hash, file identity) and never reads the current policy, so a
 * changed or re-approved destination can never redirect an uncertain upload anywhere else.
 */
async function reconcileStored(summary: Summary): Promise<void> {
  const rows = await listReconciliationPeExports(BATCH_LIMIT);
  if (rows === "error") return;
  for (const row of rows) {
    if (!row.zvooveEmployeeId || !row.pdfSha256 || !row.byteSize) continue;
    const ref = await getCompletionExportRef(row.documentId);
    if (ref === null || ref === "error" || ref.pdfSha256 !== row.pdfSha256 || !ref.exportFilename) continue;
    if (row.zvooveContactId !== null && row.zvooveContactDbId !== null) {
      // The uncertain upload answered with a file identity: verify exactly that file.
      const read = await readbackMatches(row.zvooveContactId, row.zvooveContactDbId, row.pdfSha256, transferTimeoutMs(row.byteSize));
      if (read.match === true && (await finalizePeExport({ exportId: row.id, claimToken: null, contactId: row.zvooveContactId, contactDbId: row.zvooveContactDbId }))) {
        summary.reconciled += 1;
      }
      continue;
    }
    const list = await readAllEmployeeDocumentEntries(row.zvooveEmployeeId);
    if (!list.ok) continue;
    const copy = await findRemoteCopy(list.data, ref.exportFilename, row.pdfSha256, row.byteSize);
    if (copy.kind === "found" && (await finalizePeExport({ exportId: row.id, claimToken: null, contactId: copy.contactId, contactDbId: copy.contactDbId }))) {
      summary.reconciled += 1;
    }
  }
}

export async function runBelehrungPeExport(): Promise<PeExportSummary> {
  if (!isBelehrungPeExportEnabled()) return { enabled: false };

  // The switch alone never uploads: the audited policy must hold a cutoff AND an approved destination.
  const policy = await getPePolicy();
  if (policy === "error") return { enabled: true, blocked: "policy_unreadable" };
  if (!policy.cutoffAt) return { enabled: true, blocked: "no_cutoff" };
  if (!policy.categoryId || !PE_CATEGORY_PATTERN.test(policy.categoryId) || !policy.destinationKind) return { enabled: true, blocked: "no_destination" };
  const destination = { kind: policy.destinationKind, categoryId: policy.categoryId };

  const summary: Summary = {
    enabled: true,
    enqueued: 0,
    staleSwept: 0,
    exported: 0,
    adopted: 0,
    failed: 0,
    reconciliationRequired: 0,
    deferredCandidate: 0,
    blockedIdentity: 0,
    blockedOther: 0,
    skippedOther: 0,
    reconciled: 0,
  };

  const deadline = Date.now() + RUN_BUDGET_MS;
  const enqueued = await enqueuePeExports();
  if (enqueued !== "error") summary.enqueued = enqueued;
  const swept = await sweepStalePeExports(STALE_CLAIM_MINUTES);
  if (swept !== "error") summary.staleSwept = swept;

  const rows = await listClaimablePeExports(MAX_ATTEMPTS, BATCH_LIMIT);
  if (rows !== "error") {
    for (const row of rows) {
      if (Date.now() >= deadline) break;
      await exportOne(row, destination, summary);
    }
  }
  if (Date.now() < deadline) await reconcileStored(summary);
  return summary;
}
