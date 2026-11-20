import "server-only";
import { createHash } from "node:crypto";
import { enqueueCompletionExport } from "@/lib/zvoove/outbound/completion-export-rpc";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Branch } from "@/lib/data/branches";
import {
  COMPLETION_GENERATOR_VERSION,
  CompletionIdentityUnavailableError,
  PERSONALNUMMER_SOURCES,
  completionFilename,
  renderCompletionDocument,
  renderedIdentity,
  type CompletionSource,
  type PersonalnummerSource,
  type CompletionStage,
} from "./render";

// Generation, verified retrieval and recovery of the stored Belehrungen completion document.
// Lifecycle (database-enforced, 20261119100000_belehrung_completion_documents.sql):
//   claim (lease) -> read source -> identity (Personalnummer + source, else identity_unavailable) -> render
//   -> upload (private, never overwrites) -> read back + verify SHA-256 -> finalize_v2 (records the identity)
// Any failure marks the attempt failed with a closed code and leaves the submission untouched. A
// finalized document is never regenerated. Logs carry codes only - never names, bytes or paths.

export const COMPLETION_BUCKET = "belehrung-completion-documents";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GENERIC_ERROR = "Die Aktion konnte nicht durchgeführt werden. Bitte versuchen Sie es erneut.";

export type CompletionErrorCode =
  | "source_unavailable"
  | "render_failed"
  | "storage_failed"
  | "finalize_failed"
  | "identity_unavailable"
  | "unexpected";

export type GenerateCompletionResult =
  | { status: "finalized" | "already_finalized"; documentId: string }
  | { status: "in_progress" }
  | { status: "deferred"; reason: "backoff" | "exhausted" }
  | { status: "no_submission" }
  | { status: "failed"; errorCode: CompletionErrorCode };

const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

type ClaimRow = { outcome: string; document_id: string | null; claim_token: string | null };

type SourceRow = {
  submission_id: string;
  applicant_id: string;
  first_name: string | null;
  last_name: string | null;
  personalnummer: string | null;
  personalnummer_source: string | null;
  submitted_at: string;
  confirmation_text_version: string;
  confirmation_text: string;
  stages: {
    stage: CompletionStage["stage"];
    video_version: number | null;
    question_set_version: number | null;
    video_ended_at: string;
    passed_at: string;
    renewal_due_on: string;
  }[];
};

async function readSource(submissionId: string): Promise<CompletionSource | null> {
  const { data, error } = await createAdminClient().rpc("get_belehrung_completion_source", {
    p_submission_id: submissionId,
  });
  if (error) {
    console.error("belehrung_completion_source_failed", { code: error.code ?? "UNKNOWN" });
    return null;
  }
  const row = ((data ?? []) as SourceRow[])[0];
  if (!row) return null;
  return {
    submissionId: row.submission_id,
    applicantId: row.applicant_id,
    firstName: row.first_name,
    lastName: row.last_name,
    personalnummer: row.personalnummer,
    personalnummerSource: PERSONALNUMMER_SOURCES.includes(row.personalnummer_source as PersonalnummerSource)
      ? (row.personalnummer_source as PersonalnummerSource)
      : null,
    submittedAt: row.submitted_at,
    confirmationTextVersion: row.confirmation_text_version,
    confirmationText: row.confirmation_text,
    stages: row.stages.map((stage) => ({
      stage: stage.stage,
      videoVersion: stage.video_version,
      questionSetVersion: stage.question_set_version,
      videoEndedAt: stage.video_ended_at,
      passedAt: stage.passed_at,
      renewalDueOn: stage.renewal_due_on,
    })),
  };
}

async function removeObject(path: string): Promise<void> {
  try {
    await createAdminClient().storage.from(COMPLETION_BUCKET).remove([path]);
  } catch {
    // Best effort: an orphaned private object is harmless and never referenced.
  }
}

async function failAttempt(documentId: string, claimToken: string, errorCode: CompletionErrorCode): Promise<void> {
  const { error } = await createAdminClient().rpc("fail_belehrung_completion_document", {
    p_document_id: documentId,
    p_claim_token: claimToken,
    p_error_code: errorCode,
  });
  if (error) console.error("belehrung_completion_fail_record_failed", { code: error.code ?? "UNKNOWN" });
}

/**
 * Generates the document for one submission if (and only if) it is due. Idempotent and safe under
 * concurrency: the database lease lets exactly one caller proceed. `manual` (an Office retry)
 * ignores the automatic attempt bound and backoff, never a live lease. Never throws.
 */
export async function generateCompletionDocument(
  submissionId: string,
  options: { manual?: boolean } = {},
): Promise<GenerateCompletionResult> {
  const supabase = createAdminClient();

  let claim: ClaimRow | undefined;
  try {
    const { data, error } = await supabase.rpc("claim_belehrung_completion_document", {
      p_submission_id: submissionId,
      p_manual: options.manual === true,
    });
    if (error) {
      console.error("belehrung_completion_claim_failed", { code: error.code ?? "UNKNOWN" });
      return { status: "failed", errorCode: "unexpected" };
    }
    claim = (data as ClaimRow[] | null)?.[0];
  } catch {
    return { status: "failed", errorCode: "unexpected" };
  }

  if (!claim) return { status: "failed", errorCode: "unexpected" };
  switch (claim.outcome) {
    case "no_submission":
      return { status: "no_submission" };
    case "already_finalized":
      return { status: "already_finalized", documentId: claim.document_id as string };
    case "in_progress":
      return { status: "in_progress" };
    case "backoff":
    case "exhausted":
      return { status: "deferred", reason: claim.outcome };
    case "claimed":
      break;
    default:
      return { status: "failed", errorCode: "unexpected" };
  }

  const documentId = claim.document_id as string;
  const claimToken = claim.claim_token as string;
  let uploadedPath: string | null = null;

  try {
    const source = await readSource(submissionId);
    if (!source) {
      await failAttempt(documentId, claimToken, "source_unavailable");
      return { status: "failed", errorCode: "source_unavailable" };
    }

    // The identity printed into the PDF is the identity recorded with it. Without a Personalnummer there is
    // nothing valid to print and no document is produced (closed code; the sweep waits for a zvoove link).
    const identity = renderedIdentity(source);
    if (!identity) {
      await failAttempt(documentId, claimToken, "identity_unavailable");
      return { status: "failed", errorCode: "identity_unavailable" };
    }

    let bytes: Uint8Array;
    try {
      bytes = await renderCompletionDocument(source);
    } catch (error) {
      if (error instanceof CompletionIdentityUnavailableError) {
        await failAttempt(documentId, claimToken, "identity_unavailable");
        return { status: "failed", errorCode: "identity_unavailable" };
      }
      console.error("belehrung_completion_render_failed");
      await failAttempt(documentId, claimToken, "render_failed");
      return { status: "failed", errorCode: "render_failed" };
    }

    const pdfSha256 = sha256Hex(bytes);
    const applicantId = source.applicantId;
    // One object per attempt: a path is never reused, so an upload can never overwrite anything.
    const storagePath = `${applicantId}/${documentId}-${claimToken}.pdf`;
    const bucket = supabase.storage.from(COMPLETION_BUCKET);

    const { error: uploadError } = await bucket.upload(storagePath, bytes, {
      contentType: "application/pdf",
      upsert: false,
    });
    if (uploadError) {
      console.error("belehrung_completion_upload_failed", { code: uploadError.name ?? "UNKNOWN" });
      await failAttempt(documentId, claimToken, "storage_failed");
      return { status: "failed", errorCode: "storage_failed" };
    }
    uploadedPath = storagePath;

    // Read the stored bytes back: what the database will vouch for is what Storage holds.
    const { data: stored, error: readError } = await bucket.download(storagePath);
    const readBack = stored ? new Uint8Array(await stored.arrayBuffer()) : null;
    if (readError || !readBack || readBack.length !== bytes.length || sha256Hex(readBack) !== pdfSha256) {
      console.error("belehrung_completion_readback_failed", { code: readError?.name ?? "MISMATCH" });
      await removeObject(storagePath);
      await failAttempt(documentId, claimToken, "storage_failed");
      return { status: "failed", errorCode: "storage_failed" };
    }

    // Versioned finalize: records the exact identity that was rendered. The six-argument function no longer
    // finalizes anything, so no path can store a document without its identity.
    const { error: finalizeError } = await supabase.rpc("finalize_belehrung_completion_document_v2", {
      p_document_id: documentId,
      p_claim_token: claimToken,
      p_storage_path: storagePath,
      p_pdf_sha256: pdfSha256,
      p_byte_size: bytes.length,
      p_generator_version: COMPLETION_GENERATOR_VERSION,
      p_rendered_personalnummer: identity.personalnummer,
      p_rendered_personalnummer_source: identity.source,
    });
    if (finalizeError) {
      console.error("belehrung_completion_finalize_failed", { code: finalizeError.code ?? "UNKNOWN" });
      await removeObject(storagePath);
      if (finalizeError.code === "P0002") return { status: "in_progress" };
      await failAttempt(documentId, claimToken, "finalize_failed");
      return { status: "failed", errorCode: "finalize_failed" };
    }
    // BEL-CX: the finalized document is queued for the zvoove export in the same breath (idempotent, one row
    // per document). A failure here changes nothing for the applicant or the document: the export job's sweep
    // queues any finalized document that has no row.
    await enqueueCompletionExport(documentId).catch(() => undefined);
    return { status: "finalized", documentId };
  } catch (error) {
    console.error("belehrung_completion_unexpected", { name: error instanceof Error ? error.name : "UNKNOWN" });
    if (uploadedPath) await removeObject(uploadedPath);
    await failAttempt(documentId, claimToken, "unexpected");
    return { status: "failed", errorCode: "unexpected" };
  }
}

export type CompletionRecoverySummary = { due: number; finalized: number; failed: number; skipped: number };

/**
 * Durable recovery: generates every document that is due (missing, pending, failed within the
 * automatic bound and past backoff, or interrupted). Sequential, bounded by `limit` and a wall-clock
 * budget. Safe to run concurrently with itself and with the post-submission attempt.
 */
export async function runCompletionRecovery(
  options: { limit?: number; budgetMs?: number } = {},
): Promise<CompletionRecoverySummary> {
  const deadline = Date.now() + (options.budgetMs ?? 90_000);
  const summary: CompletionRecoverySummary = { due: 0, finalized: 0, failed: 0, skipped: 0 };

  const { data, error } = await createAdminClient().rpc("list_belehrung_completion_documents_needing_generation", {
    p_limit: options.limit ?? 20,
  });
  if (error) {
    console.error("belehrung_completion_recovery_list_failed", { code: error.code ?? "UNKNOWN" });
    return summary;
  }

  const ids = ((data ?? []) as { submission_id: string }[]).map((row) => row.submission_id);
  summary.due = ids.length;
  for (const id of ids) {
    if (Date.now() >= deadline) {
      summary.skipped += 1;
      continue;
    }
    const result = await generateCompletionDocument(id);
    if (result.status === "finalized") summary.finalized += 1;
    else if (result.status === "failed") summary.failed += 1;
    else summary.skipped += 1;
  }
  return summary;
}

// ------------------------------------------------------------------ reads

export type CompletionState = "not_available" | "pending" | "generating" | "failed" | "finalized";

export type CompletionDocumentView = {
  state: CompletionState;
  submittedAt: string | null;
  generatedAt: string | null;
  byteSize: number | null;
  attemptCount: number;
  errorCode: string | null;
  /** A 'generating' attempt whose lease ran out (interrupted): eligible for a manual retry. */
  leaseExpired: boolean;
};

type ViewRow = {
  state: string;
  document_id: string | null;
  submission_id: string | null;
  submitted_at: string | null;
  generated_at: string | null;
  byte_size: number | null;
  pdf_sha256: string | null;
  storage_path: string | null;
  attempt_count: number;
  last_error_code: string | null;
  lease_expired: boolean;
};

const STATES = new Set(["not_available", "pending", "generating", "failed", "finalized"]);

type Read = { view: CompletionDocumentView; row: ViewRow } | null;

function mapRow(row: ViewRow | undefined): Read {
  if (!row || !STATES.has(row.state)) return null;
  return {
    row,
    view: {
      state: row.state as CompletionState,
      submittedAt: row.submitted_at,
      generatedAt: row.generated_at,
      byteSize: row.byte_size,
      attemptCount: row.attempt_count,
      errorCode: row.last_error_code,
      leaseExpired: row.lease_expired,
    },
  };
}

/** Branch-checked read (SECURITY DEFINER, service_role only). Null for any failure or non-match. */
async function readOffice(applicantId: string, branch: Branch): Promise<Read> {
  if (!UUID_PATTERN.test(applicantId)) return null;
  const { data, error } = await createAdminClient().rpc("office_get_belehrung_completion_document", {
    p_applicant_id: applicantId,
    p_office_branch: branch,
  });
  if (error) {
    if (error.code !== "P0002") console.error("belehrung_completion_office_read_failed", { code: error.code ?? "UNKNOWN" });
    return null;
  }
  return mapRow(((data ?? []) as ViewRow[])[0]);
}

async function readLohn(lohnUserId: string, applicantId: string): Promise<Read> {
  if (!UUID_PATTERN.test(applicantId) || !UUID_PATTERN.test(lohnUserId)) return null;
  const { data, error } = await createAdminClient().rpc("lohn_get_belehrung_completion_document", {
    p_lohn_user_id: lohnUserId,
    p_applicant_id: applicantId,
  });
  if (error) {
    if (error.code !== "P0002" && error.code !== "42501") {
      console.error("belehrung_completion_lohn_read_failed", { code: error.code ?? "UNKNOWN" });
    }
    return null;
  }
  return mapRow(((data ?? []) as ViewRow[])[0]);
}

export async function getOfficeCompletionDocument(
  applicantId: string,
  branch: Branch,
): Promise<CompletionDocumentView | null> {
  return (await readOffice(applicantId, branch))?.view ?? null;
}

export async function getLohnCompletionDocument(
  lohnUserId: string,
  applicantId: string,
): Promise<CompletionDocumentView | null> {
  return (await readLohn(lohnUserId, applicantId))?.view ?? null;
}

export type CompletionDownloadResult =
  | { status: "ok"; bytes: Buffer; filename: string }
  | { status: "not_found" | "not_ready" | "unavailable" };

/** Downloads the stored PDF and verifies size and SHA-256 against what the database recorded. */
async function loadVerified(read: Read): Promise<CompletionDownloadResult> {
  if (!read) return { status: "not_found" };
  const { row } = read;
  if (
    row.state !== "finalized" ||
    !row.storage_path ||
    !row.pdf_sha256 ||
    typeof row.byte_size !== "number" ||
    !row.submitted_at
  ) {
    return { status: "not_ready" };
  }
  const { data, error } = await createAdminClient().storage.from(COMPLETION_BUCKET).download(row.storage_path);
  if (error || !data) {
    console.error("belehrung_completion_download_failed", { code: error?.name ?? "UNKNOWN" });
    return { status: "unavailable" };
  }
  const bytes = Buffer.from(await data.arrayBuffer());
  if (bytes.length !== row.byte_size || sha256Hex(bytes) !== row.pdf_sha256) {
    console.error("belehrung_completion_integrity_failed");
    return { status: "unavailable" };
  }
  return { status: "ok", bytes, filename: completionFilename(row.submitted_at) };
}

export async function getOfficeCompletionDownload(applicantId: string, branch: Branch) {
  return loadVerified(await readOffice(applicantId, branch));
}

export async function getLohnCompletionDownload(lohnUserId: string, applicantId: string) {
  return loadVerified(await readLohn(lohnUserId, applicantId));
}

export type CompletionRetryResult =
  | { success: true; state: CompletionState }
  | { success: false; error: string };

const RETRY_MESSAGES = {
  in_progress: "Der Belehrungsnachweis wird gerade erstellt. Bitte laden Sie die Seite in einem Moment neu.",
  not_retryable: "Für diese:n Mitarbeiter:in kann kein Belehrungsnachweis erstellt werden.",
  failed: "Der Belehrungsnachweis konnte nicht erstellt werden. Bitte versuchen Sie es später erneut.",
  identity_unavailable:
    "Der Belehrungsnachweis kann erst erstellt werden, wenn der Mitarbeiter:in eine Personalnummer aus zvoove zugeordnet ist.",
} as const;

/**
 * Office recovery action. Authorization is the branch-checked read; generation is the same
 * lease-fenced, idempotent routine the automatic path uses, so a double click, a concurrent
 * automatic attempt or a finalized document can never create a second one.
 */
export async function retryOfficeCompletionGeneration(
  applicantId: string,
  branch: Branch,
): Promise<CompletionRetryResult> {
  const read = await readOffice(applicantId, branch);
  if (!read) return { success: false, error: GENERIC_ERROR };

  const { state, leaseExpired } = read.view;
  if (state === "finalized") return { success: true, state };
  if (state === "not_available" || !read.row.submission_id) return { success: false, error: RETRY_MESSAGES.not_retryable };
  if (state === "generating" && !leaseExpired) return { success: false, error: RETRY_MESSAGES.in_progress };

  const result = await generateCompletionDocument(read.row.submission_id, { manual: true });
  switch (result.status) {
    case "finalized":
    case "already_finalized":
      return { success: true, state: "finalized" };
    case "in_progress":
      return { success: false, error: RETRY_MESSAGES.in_progress };
    case "no_submission":
      return { success: false, error: RETRY_MESSAGES.not_retryable };
    case "failed":
      return {
        success: false,
        error: result.errorCode === "identity_unavailable" ? RETRY_MESSAGES.identity_unavailable : RETRY_MESSAGES.failed,
      };
    default:
      return { success: false, error: RETRY_MESSAGES.failed };
  }
}
