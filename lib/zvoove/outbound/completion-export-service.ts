import "server-only";
import {
  checkCompletionIdentity,
  getCompletionExportRef,
  loadVerifiedCompletionBytes,
  type CompletionIdentityCheck,
} from "@/lib/belehrungen/completion/export-interface";
import { exportDocumentToCandidate, listCandidateFileIdentities } from "./candidate-document-adapter";
import { completionExportSweepSince, isCompletionExportEnabled } from "./completion-export-gate";
import {
  claimCompletionExport,
  enqueueCompletionExport,
  enqueueCompletionExportsSince,
  finalizeCompletionExport,
  getCompletionExportRow,
  listDueCompletionExports,
  markCompletionUploadStarted,
  settleCompletionExport,
  sweepStaleCompletionExports,
  type CompletionBlockReason,
  type CompletionExportMode,
} from "./completion-export-rpc";
import { RECOVERY_TIME_BUDGET_MS, verifyRemoteDocumentPresence } from "./document-presence";
import { RECEIPT_KONTAKT_TYPE } from "./document-routing";
import { getApplicantZvooveIdentityLink } from "./osh-export-rpc";
import { loadApplicantIdentityNames } from "./applicant-identity-names";
import { resolvePersonalnummerIdentityCore } from "./personalnummer-identity-resolver";
import { classifyIdentityFailure } from "./verified-employee-resolver";

/**
 * Candidate-only export of the finalized Belehrungsnachweis PDF to the applicant's EXISTING PE Kontakt in
 * zvoove, next to the Einreichungsnachweis (separate file, never replaced). The Kontakt lookup, the single
 * create-if-missing, the multipart upload and the read-back are the established candidate adapter code
 * (candidate-document-adapter.ts); nothing here talks HTTP to zvoove itself.
 *
 * Per ledger row, in this order, every step fail-closed:
 *   1. atomic claim (one worker per row; an attempt is consumed; no transaction is open during any call)
 *   2. the completion document is finalized and equals the SHA-256 recorded in the ledger
 *   3. the stored link is resolved by the existing Personalnummer identity resolver against the LIVE record
 *   4. the authoritative completion identity check answers exactly "match" (every other word blocks)
 *   5. a confirmed employee is NOT uploaded to (no employee endpoint, no new Kontakt): blocked_employee
 *   6. the stored PDF is loaded and its size and SHA-256 verified
 *   7. the candidate's files are read; a byte-identical copy is ADOPTED, an unreadable listing sends nothing
 *   8. "upload started" is recorded, the adapter uploads once and reads the file back
 * An uncertain outcome is reconciliation_required and is only ever re-READ (reconcile mode), never re-sent.
 * Never throws. Never logs names, Personalnummer, paths, bytes or raw zvoove responses.
 */

export const COMPLETION_EXPORT_MAX_ATTEMPTS = 5;
export const COMPLETION_EXPORT_MAX_RECONCILE_ATTEMPTS = 6;
const STALE_CLAIM_MINUTES = 10;
const BACKOFF_MINUTES = [10, 30, 120, 360, 720];
const LINK_WAIT_MINUTES = 30;
const DEFAULT_BUDGET_MS = 240_000;
const MIN_TIME_FOR_ONE_ROW_MS = 150_000;

export type CompletionExportOutcome =
  | "exported"
  | "adopted"
  | "blocked_employee"
  | "blocked_identity"
  | "failed"
  | "reconciliation_required"
  | "deferred"
  | "claimed_elsewhere"
  | "skipped";

export type CompletionExportSummary = {
  enabled: boolean;
  enqueued: number;
  staleReleased: number;
  due: number;
  exported: number;
  adopted: number;
  blockedEmployee: number;
  blockedIdentity: number;
  failed: number;
  reconciliationRequired: number;
  deferred: number;
  skipped: number;
};

export function newCompletionExportSummary(enabled: boolean): CompletionExportSummary {
  return {
    enabled,
    enqueued: 0,
    staleReleased: 0,
    due: 0,
    exported: 0,
    adopted: 0,
    blockedEmployee: 0,
    blockedIdentity: 0,
    failed: 0,
    reconciliationRequired: 0,
    deferred: 0,
    skipped: 0,
  };
}

function tally(summary: CompletionExportSummary, outcome: CompletionExportOutcome): void {
  switch (outcome) {
    case "exported": summary.exported += 1; break;
    case "adopted": summary.adopted += 1; break;
    case "blocked_employee": summary.blockedEmployee += 1; break;
    case "blocked_identity": summary.blockedIdentity += 1; break;
    case "failed": summary.failed += 1; break;
    case "reconciliation_required": summary.reconciliationRequired += 1; break;
    case "deferred": summary.deferred += 1; break;
    default: summary.skipped += 1;
  }
}

const backoffFor = (attempts: number) => BACKOFF_MINUTES[Math.min(Math.max(attempts, 1), BACKOFF_MINUTES.length) - 1];

const COMPLETION_CHECK_BLOCKS: Partial<Record<CompletionIdentityCheck, CompletionBlockReason>> = {
  not_recorded: "identity_not_recorded",
  no_link: "identity_no_link",
  transition_evidence_required: "identity_transition_evidence_required",
  mismatch: "identity_mismatch",
};

/** Processes one claimed-or-claimable ledger row. Never throws. */
export async function exportCompletionRow(input: {
  exportId: string;
  mode: CompletionExportMode;
}): Promise<CompletionExportOutcome> {
  try {
    return await exportCompletionRowUnsafe(input);
  } catch (err) {
    // The claim (if any) stays in_flight: the stale sweep decides (never started -> pending, started ->
    // reconciliation_required). Nothing is retried blindly here.
    console.error("belehrung_completion_export_unexpected_error", { name: err instanceof Error ? err.name : "UNKNOWN" });
    return "failed";
  }
}

async function exportCompletionRowUnsafe({ exportId, mode }: { exportId: string; mode: CompletionExportMode }): Promise<CompletionExportOutcome> {
  const maxAttempts = mode === "upload" ? COMPLETION_EXPORT_MAX_ATTEMPTS : COMPLETION_EXPORT_MAX_RECONCILE_ATTEMPTS;
  const claim = await claimCompletionExport({ exportId, mode, maxAttempts });
  if (claim === "error") return "skipped";
  if (claim === null) return "claimed_elsewhere";
  const token = claim.claimToken;

  const row = await getCompletionExportRow(exportId);
  // Shared settle helpers. A transient problem in upload mode is 'failed' (retried with backoff up to the
  // bound, then an Office retry); in reconcile mode the row stays reconciliation_required.
  const attemptsNow = row && row !== "error" ? row.attempts : 1;
  const retryLater = async (code: string): Promise<CompletionExportOutcome> => {
    const status = mode === "upload" ? "failed" : "reconciliation_required";
    await settleCompletionExport({ exportId, claimToken: token, status, errorCode: code, retryMinutes: backoffFor(attemptsNow) });
    return status === "failed" ? "failed" : "reconciliation_required";
  };
  const blockIdentity = async (reason: CompletionBlockReason, code: string): Promise<CompletionExportOutcome> => {
    // A reconcile-mode row may already hold a possibly-landed file: it must stay reconciliation_required.
    if (mode === "reconcile") return retryLater(code);
    await settleCompletionExport({ exportId, claimToken: token, status: "blocked_identity", errorCode: code, blockReason: reason });
    return "blocked_identity";
  };

  if (row === "error" || row === null) return retryLater("ledger_unavailable");

  // 2. the document
  const ref = await getCompletionExportRef(row.documentId);
  if (ref === "error") return retryLater("ref_unavailable");
  if (ref === null || ref.status !== "finalized" || !ref.pdfSha256 || !ref.exportFilename) return retryLater("document_not_ready");
  if (ref.pdfSha256 !== row.pdfSha256 || ref.byteSize !== row.byteSize) return retryLater("document_changed");

  // 3. identity against the live record
  const link = await getApplicantZvooveIdentityLink(row.applicantId);
  if (link === "error") return retryLater("link_unavailable");
  if (link === null) return blockIdentity("identity_no_link", "no_link");
  if (!link.resourceId) {
    // The Office export has not resolved a zvoove record for this applicant yet: nothing was decided and
    // nothing sent. Wait without consuming the attempt.
    await settleCompletionExport({ exportId, claimToken: token, status: mode === "upload" ? "pending" : "reconciliation_required", errorCode: "link_not_ready", retryMinutes: LINK_WAIT_MINUTES });
    return "deferred";
  }
  const identity = await resolvePersonalnummerIdentityCore(
    link.personalnummer,
    link.resourceType,
    link.resourceId,
    link.personalnummerSource,
    () => loadApplicantIdentityNames(row.applicantId),
  );
  if (!identity.resolved) {
    const failure = classifyIdentityFailure(identity);
    if (failure.kind === "unavailable") return retryLater("zvoove_read_failed");
    return blockIdentity(failure.reason, failure.reason);
  }

  // 4. the authoritative gate: ONLY "match" proceeds
  const check = await checkCompletionIdentity(row.documentId, { personalnummer: link.personalnummer, source: link.personalnummerSource });
  if (check === "error") return retryLater("identity_check_unavailable");
  if (check !== "match") {
    const reason = COMPLETION_CHECK_BLOCKS[check];
    if (!reason) return retryLater("document_not_ready");
    return blockIdentity(reason, `completion_${check}`);
  }

  // 5. already an employee: blocked, terminal, nothing written (only reachable for an upload that never started)
  if (identity.resourceType === "employee") {
    if (mode === "reconcile") return retryLater("employee_converted_during_reconcile");
    await settleCompletionExport({ exportId, claimToken: token, status: "blocked_employee", errorCode: "employee_converted", blockReason: "employee_converted" });
    return "blocked_employee";
  }
  const candidateId = identity.resourceId;

  // 6. the stored bytes
  const loaded = await loadVerifiedCompletionBytes(row.documentId);
  if (loaded.status !== "ok") return retryLater("source_unreadable");
  if (loaded.sha256 !== row.pdfSha256 || loaded.byteSize !== row.byteSize) return retryLater("document_changed");

  // 7. existing copy? (read-only; always strict: an unreadable listing sends nothing)
  let presence: Awaited<ReturnType<typeof verifyRemoteDocumentPresence>>;
  try {
    presence = await verifyRemoteDocumentPresence({
      listFiles: (onFailure) => listCandidateFileIdentities(candidateId, onFailure),
      expectedSha256: row.pdfSha256,
      expectedBytes: loaded.byteSize,
      timeBudgetMs: RECOVERY_TIME_BUDGET_MS,
    });
  } catch {
    presence = { outcome: "unknown", reason: "listing_failed" };
  }
  if (presence.outcome === "found") {
    const ok = await finalizeCompletionExport({
      exportId,
      claimToken: token,
      contactId: presence.file.contactId,
      contactDbId: presence.file.contactDbId,
      kontaktId: null,
    });
    return ok ? "adopted" : "reconciliation_required";
  }
  if (presence.outcome === "unknown") return retryLater("presence_unknown");
  if (mode === "reconcile") {
    // "no match" is advisory, never proof of absence: a possibly-landed upload is never released for re-sending.
    return retryLater("not_found_remote");
  }

  // 8. the single upload
  if (!(await markCompletionUploadStarted(exportId, token))) return "claimed_elsewhere";
  const result = await exportDocumentToCandidate({
    candidateResourceId: candidateId,
    kontaktType: RECEIPT_KONTAKT_TYPE,
    fileBuffer: loaded.bytes,
    filename: ref.exportFilename,
    mimeType: "application/pdf",
    expectedSha256: row.pdfSha256,
    correlation: { documentType: "belehrungsnachweis" },
  });

  if (result.outcome === "success") {
    const ok = await finalizeCompletionExport({
      exportId,
      claimToken: token,
      contactId: result.zvooveContactId,
      contactDbId: result.zvooveContactDbId,
      kontaktId: result.zvooveKontaktId,
    });
    // Finalize that did not complete leaves the claim in_flight: the sweep marks it reconciliation_required
    // and the next reconcile run adopts the verified remote copy. Never re-uploaded.
    return ok ? "exported" : "reconciliation_required";
  }

  const certainlyNotWritten =
    result.outcome === "failed" && result.failureStage !== "file_upload" && result.failureStage !== "file_readback";
  if (certainlyNotWritten) {
    await settleCompletionExport({ exportId, claimToken: token, status: "failed", errorCode: result.errorCode ?? "upload_failed", retryMinutes: backoffFor(attemptsNow) });
    return "failed";
  }
  await settleCompletionExport({
    exportId,
    claimToken: token,
    status: "reconciliation_required",
    errorCode: result.errorCode ?? "uncertain",
    retryMinutes: backoffFor(attemptsNow),
  });
  return "reconciliation_required";
}

/**
 * Queues a just-finalized document and, when the gate is open, exports it right away (event-driven path;
 * called after the applicant's response). The same row is also picked up by the durable job, so a crash
 * here loses nothing. Never throws.
 */
export async function queueAndExportCompletionDocument(documentId: string): Promise<CompletionExportOutcome | "queued"> {
  try {
    const id = await enqueueCompletionExport(documentId);
    if (id === null || id === "error") return "skipped";
    if (!isCompletionExportEnabled()) return "queued";
    return await exportCompletionRow({ exportId: id, mode: "upload" });
  } catch {
    return "skipped";
  }
}

/** Durable job: release stale claims, queue missing rows, process what is due. Idempotent and concurrency-safe. */
export async function runCompletionExportJob(options: { limit?: number; budgetMs?: number; now?: () => number } = {}): Promise<CompletionExportSummary> {
  const enabled = isCompletionExportEnabled();
  const summary = newCompletionExportSummary(enabled);
  if (!enabled) return summary;
  const now = options.now ?? Date.now;
  const deadline = now() + (options.budgetMs ?? DEFAULT_BUDGET_MS);

  const stale = await sweepStaleCompletionExports(STALE_CLAIM_MINUTES);
  if (stale !== "error") summary.staleReleased = stale;
  const enqueued = await enqueueCompletionExportsSince(completionExportSweepSince(now()));
  if (enqueued !== "error") summary.enqueued = enqueued;

  const due = await listDueCompletionExports({
    limit: options.limit ?? 10,
    maxAttempts: COMPLETION_EXPORT_MAX_ATTEMPTS,
    maxReconcileAttempts: COMPLETION_EXPORT_MAX_RECONCILE_ATTEMPTS,
  });
  if (due === "error") return summary;
  summary.due = due.length;
  for (const item of due) {
    if (deadline - now() < MIN_TIME_FOR_ONE_ROW_MS) {
      summary.skipped += 1;
      continue;
    }
    tally(summary, await exportCompletionRow({ exportId: item.exportId, mode: item.mode }));
  }
  return summary;
}
