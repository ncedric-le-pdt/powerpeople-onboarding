import "server-only";
import { createHash } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { RECEIPT_GENERATOR_VERSION, renderSubmissionReceipt } from "./render";
import { SnapshotIntegrityError, parseStoredSnapshot, type StoredSubmissionEvidence } from "./snapshot";
import type { StoredReceiptRef } from "./receipt-view";

// Generation, verified retrieval and recovery of the stored Einreichungsnachweis.
//
// Lifecycle (database-enforced, see 20261029090000_submission_receipts.sql):
//   claim (lease)  ->  read snapshot  ->  render  ->  upload (private, never overwrites)
//   ->  read back + verify SHA-256  ->  finalize
// Any failure marks the attempt failed with a closed code and leaves the submission untouched.
// A finalized receipt is never regenerated: claim answers `already_finalized`. Logs carry codes
// only - never snapshot content, bytes, names, paths or checksums.

export const RECEIPT_BUCKET = "submission-receipts";

export type ReceiptFailureCode =
  | "snapshot_unavailable"
  | "snapshot_integrity"
  | "render_failed"
  | "storage_failed"
  | "finalize_failed"
  | "unexpected";

export type GenerateReceiptResult =
  | { status: "finalized"; receiptId: string }
  | { status: "already_finalized"; receiptId: string }
  /** Another attempt holds a live lease. */
  | { status: "in_progress" }
  /** Automatic attempts only: waiting out the retry backoff, or the automatic bound is reached. */
  | { status: "deferred"; reason: "backoff" | "exhausted" }
  /** The applicant has no submission snapshot (submitted before the evidence model): never generated. */
  | { status: "no_submission" }
  /** A submission from before the rollout boundary, without a recorded decision to generate it. */
  | { status: "historical_not_authorized" }
  | { status: "failed"; failureCode: ReceiptFailureCode };

export const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

type ClaimRow = {
  outcome: string;
  receipt_id: string | null;
  claim_token: string | null;
  submission_id: string | null;
  snapshot_sha256: string | null;
};

/**
 * Reads the snapshot only through a live generation claim: the database returns it for this
 * receipt while (and only while) the caller holds the unexpired claim token, so a wrong applicant id
 * or a stale/foreign token yields nothing. `expectedSubmissionId` (from the claim) is cross-checked.
 */
async function readEvidence(
  receiptId: string,
  claimToken: string,
  expectedSubmissionId: string | null,
): Promise<StoredSubmissionEvidence | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("get_submission_evidence_for_claim", {
    p_receipt_id: receiptId,
    p_claim_token: claimToken,
  });
  if (error) {
    console.error("receipt_snapshot_read_failed", { code: error.code ?? "UNKNOWN" });
    return null;
  }
  const row = (data as
    | {
        submission_id: string;
        submitted_at: string;
        form_version: string;
        evidence_level: "confirmed" | "legacy_unconfirmed";
        snapshot_canonical: string;
        snapshot_sha256: string;
      }[]
    | null)?.[0];
  if (!row) return null;
  if (expectedSubmissionId !== null && row.submission_id !== expectedSubmissionId) {
    console.error("receipt_snapshot_submission_mismatch");
    return null;
  }
  return {
    submissionId: row.submission_id,
    submittedAt: row.submitted_at,
    formVersion: row.form_version,
    evidenceLevel: row.evidence_level,
    snapshotCanonical: row.snapshot_canonical,
    snapshotSha256: row.snapshot_sha256,
  };
}

async function removeObject(path: string): Promise<void> {
  try {
    await createAdminClient().storage.from(RECEIPT_BUCKET).remove([path]);
  } catch {
    // Best effort: an orphaned private object is harmless and never referenced.
  }
}

async function failAttempt(receiptId: string, claimToken: string, failureCode: ReceiptFailureCode): Promise<void> {
  const { error } = await createAdminClient().rpc("fail_submission_receipt_generation", {
    p_receipt_id: receiptId,
    p_claim_token: claimToken,
    p_failure_code: failureCode,
  });
  if (error) {
    console.error("receipt_fail_record_failed", { code: error.code ?? "UNKNOWN" });
  }
}

/**
 * Generates the receipt for one applicant if (and only if) it is due. Idempotent and safe under
 * concurrency: the database lease lets exactly one caller proceed. `manual` (an Office retry)
 * ignores the automatic attempt bound and backoff, never a live lease. Never throws.
 */
export async function generateSubmissionReceipt(
  applicantId: string,
  options: { manual?: boolean } = {},
): Promise<GenerateReceiptResult> {
  const supabase = createAdminClient();

  let claim: ClaimRow | undefined;
  try {
    const { data, error } = await supabase.rpc("claim_submission_receipt_generation", {
      p_applicant_id: applicantId,
      p_manual: options.manual === true,
    });
    if (error) {
      console.error("receipt_claim_failed", { code: error.code ?? "UNKNOWN" });
      return { status: "failed", failureCode: "unexpected" };
    }
    claim = (data as ClaimRow[] | null)?.[0];
  } catch {
    return { status: "failed", failureCode: "unexpected" };
  }

  if (!claim) return { status: "failed", failureCode: "unexpected" };
  switch (claim.outcome) {
    case "no_submission":
      return { status: "no_submission" };
    case "historical_not_authorized":
      return { status: "historical_not_authorized" };
    case "already_finalized":
      return { status: "already_finalized", receiptId: claim.receipt_id as string };
    case "in_progress":
      return { status: "in_progress" };
    case "backoff":
    case "exhausted":
      return { status: "deferred", reason: claim.outcome };
    case "claimed":
      break;
    default:
      return { status: "failed", failureCode: "unexpected" };
  }

  const receiptId = claim.receipt_id as string;
  const claimToken = claim.claim_token as string;
  let uploadedPath: string | null = null;

  try {
    const evidence = await readEvidence(receiptId, claimToken, claim.submission_id);
    if (!evidence) {
      await failAttempt(receiptId, claimToken, "snapshot_unavailable");
      return { status: "failed", failureCode: "snapshot_unavailable" };
    }
    if (evidence.submissionId !== claim.submission_id || evidence.snapshotSha256 !== claim.snapshot_sha256) {
      await failAttempt(receiptId, claimToken, "snapshot_integrity");
      return { status: "failed", failureCode: "snapshot_integrity" };
    }

    let bytes: Uint8Array;
    try {
      const snapshot = parseStoredSnapshot(evidence);
      bytes = await renderSubmissionReceipt(snapshot, {
        submissionId: evidence.submissionId,
        snapshotSha256: evidence.snapshotSha256,
      });
    } catch (error) {
      const code: ReceiptFailureCode =
        error instanceof SnapshotIntegrityError ? "snapshot_integrity" : "render_failed";
      console.error("receipt_render_failed", { code });
      await failAttempt(receiptId, claimToken, code);
      return { status: "failed", failureCode: code };
    }

    const pdfSha256 = sha256Hex(bytes);
    // One object per attempt: a path is never reused, so an upload can never overwrite anything.
    const storagePath = `${applicantId}/${receiptId}-${claimToken}.pdf`;
    const bucket = supabase.storage.from(RECEIPT_BUCKET);

    const { error: uploadError } = await bucket.upload(storagePath, bytes, {
      contentType: "application/pdf",
      upsert: false,
    });
    if (uploadError) {
      console.error("receipt_upload_failed", { code: uploadError.name ?? "UNKNOWN" });
      await failAttempt(receiptId, claimToken, "storage_failed");
      return { status: "failed", failureCode: "storage_failed" };
    }
    uploadedPath = storagePath;

    // Read the stored bytes back: what the database will vouch for is what Storage holds.
    const { data: stored, error: readError } = await bucket.download(storagePath);
    const readBack = stored ? new Uint8Array(await stored.arrayBuffer()) : null;
    if (readError || !readBack || readBack.length !== bytes.length || sha256Hex(readBack) !== pdfSha256) {
      console.error("receipt_readback_failed", { code: readError?.name ?? "MISMATCH" });
      await removeObject(storagePath);
      await failAttempt(receiptId, claimToken, "storage_failed");
      return { status: "failed", failureCode: "storage_failed" };
    }

    const { error: finalizeError } = await supabase.rpc("finalize_submission_receipt", {
      p_receipt_id: receiptId,
      p_claim_token: claimToken,
      p_storage_path: storagePath,
      p_pdf_sha256: pdfSha256,
      p_byte_size: bytes.length,
      p_generator_version: RECEIPT_GENERATOR_VERSION,
    });
    if (finalizeError) {
      console.error("receipt_finalize_failed", { code: finalizeError.code ?? "UNKNOWN" });
      await removeObject(storagePath);
      if (finalizeError.code === "P0002") {
        // The claim is gone (superseded or already settled): another attempt owns the outcome.
        return { status: "in_progress" };
      }
      await failAttempt(receiptId, claimToken, "finalize_failed");
      return { status: "failed", failureCode: "finalize_failed" };
    }

    return { status: "finalized", receiptId };
  } catch (error) {
    console.error("receipt_generation_unexpected", { name: error instanceof Error ? error.name : "UNKNOWN" });
    if (uploadedPath) await removeObject(uploadedPath);
    await failAttempt(receiptId, claimToken, "unexpected");
    return { status: "failed", failureCode: "unexpected" };
  }
}

export type ReceiptBytesResult =
  | { ok: true; bytes: Buffer }
  | { ok: false; reason: "storage_unavailable" | "integrity_failed" };

/**
 * Downloads the stored PDF and verifies size and SHA-256 against what the database recorded at
 * finalization. Nothing is returned that failed verification.
 */
export async function loadVerifiedReceiptBytes(ref: StoredReceiptRef): Promise<ReceiptBytesResult> {
  const { data, error } = await createAdminClient().storage.from(RECEIPT_BUCKET).download(ref.storagePath);
  if (error || !data) {
    console.error("receipt_download_failed", { code: error?.name ?? "UNKNOWN" });
    return { ok: false, reason: "storage_unavailable" };
  }
  const bytes = Buffer.from(await data.arrayBuffer());
  if (bytes.length !== ref.byteSize || sha256Hex(bytes) !== ref.pdfSha256) {
    console.error("receipt_integrity_failed", { receiptId: ref.receiptId });
    return { ok: false, reason: "integrity_failed" };
  }
  return { ok: true, bytes };
}

export type ReceiptRecoverySummary = {
  due: number;
  finalized: number;
  failed: number;
  skipped: number;
};

/**
 * Durable recovery: generates every receipt that is due (missing, pending, failed within the
 * automatic bound and past backoff, or interrupted). Sequential, bounded by `limit` and a wall-
 * clock budget so one run never outlives its trigger. Safe to run concurrently with itself and
 * with the post-submission attempt (the lease decides).
 */
export async function runReceiptRecovery(
  options: { limit?: number; budgetMs?: number; /** Restricts the run to these applicants (a targeted run). */ applicantIds?: string[] } = {},
): Promise<ReceiptRecoverySummary> {
  const limit = options.limit ?? 20;
  const deadline = Date.now() + (options.budgetMs ?? 90_000);
  const summary: ReceiptRecoverySummary = { due: 0, finalized: 0, failed: 0, skipped: 0 };

  const { data, error } = await createAdminClient().rpc("list_submission_receipts_needing_generation", {
    p_limit: limit,
    p_applicant_ids: options.applicantIds ?? null,
  });
  if (error) {
    console.error("receipt_recovery_list_failed", { code: error.code ?? "UNKNOWN" });
    return summary;
  }

  const applicantIds = ((data ?? []) as { applicant_id: string }[]).map((row) => row.applicant_id);
  summary.due = applicantIds.length;

  for (const applicantId of applicantIds) {
    if (Date.now() >= deadline) {
      summary.skipped += 1;
      continue;
    }
    const result = await generateSubmissionReceipt(applicantId);
    if (result.status === "finalized") summary.finalized += 1;
    else if (result.status === "failed") summary.failed += 1;
    else summary.skipped += 1;
  }
  return summary;
}
