import { correlationFields, type DocumentLogCorrelation, type ZvooveFailureFields } from "../failure-fields";
import type { ReconciliationSummary } from "./ambiguous-write";
import type { PresenceResult } from "./document-presence";
import type { SchemaIssue } from "./schema-issue-diagnostic";

// Structured diagnostics for the document-export path. Every event is built
// field by field from closed vocabularies and validated primitives
// (failure-fields.ts) — never an applicant, candidate, document or Zvoove
// identifier, Personalnummer, filename, MIME type, bytes, checksum, header,
// request body or raw response body. Logging never throws and never changes
// an outcome.

function emit(event: string, fields: Record<string, unknown>): void {
  try {
    console.error(event, fields);
  } catch {
    // Diagnostics must never affect an export.
  }
}

type WriteStage = "candidate_contact_create" | "candidate_contact_file_upload" | "employee_file_upload";

/**
 * A failed Zvoove WRITE request (Kontakt create / file upload) — whatever
 * the status: a definitive 400 keeps its established event name, everything
 * else (429, 500, 502, 503, 504, timeout, network error, ...) is
 * `zvoove_document_write_error`. `ambiguous` says whether the outcome is
 * unknown (the write may have landed), i.e. whether reconciliation follows.
 */
export function logDocumentWriteFailure(input: {
  stage: WriteStage;
  route: string;
  failure: ZvooveFailureFields;
  ambiguous: boolean;
  fileSizeBytes?: number;
  correlation?: DocumentLogCorrelation;
}): void {
  emit(input.failure.httpStatus === 400 ? "zvoove_document_write_rejected" : "zvoove_document_write_error", {
    stage: input.stage,
    route: input.route,
    ...input.failure,
    ambiguous: input.ambiguous,
    ...(input.fileSizeBytes !== undefined ? { fileSizeBytes: input.fileSizeBytes } : {}),
    ...correlationFields(input.correlation),
  });
}

/**
 * A complete employee document list listed more rows than files (one row per file AND document group).
 * Counts only: no identifier, file name or group name.
 */
export function logDocumentListFolded(input: {
  route: string;
  rows: number;
  files: number;
  multiGroupFiles: number;
  correlation?: DocumentLogCorrelation;
}): void {
  emit("zvoove_document_list_folded", {
    route: input.route,
    rows: input.rows,
    files: input.files,
    multiGroupFiles: input.multiGroupFiles,
    ...correlationFields(input.correlation),
  });
}

/** A failed Zvoove READ during a document export (Kontakt lookup, file listing). Nothing was written. */
export function logDocumentReadFailure(input: {
  stage: "contact_lookup" | "file_listing";
  route: string;
  failure: ZvooveFailureFields;
  correlation?: DocumentLogCorrelation;
}): void {
  emit("zvoove_document_read_error", {
    stage: input.stage,
    route: input.route,
    ...input.failure,
    ...correlationFields(input.correlation),
  });
}

/** The final non-success outcome of one document write, for joining with the persisted row. */
export function logDocumentExportOutcome(input: {
  outcome: "failed" | "reconciliation_required";
  stage: string;
  route: string;
  errorCode?: string;
  httpStatus?: number;
  fileSizeBytes: number;
  correlation?: DocumentLogCorrelation;
}): void {
  emit("zvoove_document_export_failure", {
    outcome: input.outcome,
    stage: input.stage,
    route: input.route,
    ...(input.errorCode ? { errorCode: input.errorCode } : {}),
    ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
    fileSizeBytes: input.fileSizeBytes,
    ...correlationFields(input.correlation),
  });
}

/**
 * How an ambiguous write was (or was not) resolved. `listFailure` /
 * `verifyFailure` carry the underlying cause when the re-list or the
 * content read-back itself failed (e.g. a 429).
 */
export function logReconciliationSummary(input: {
  stage: "contact_create" | "file_upload";
  route: string;
  trigger: { errorCode: string; httpStatus?: number };
  summary: ReconciliationSummary;
  listFailure?: ZvooveFailureFields;
  verifyFailure?: ZvooveFailureFields;
  correlation?: DocumentLogCorrelation;
}): void {
  emit("zvoove_reconciliation_summary", {
    stage: input.stage,
    route: input.route,
    triggerCode: input.trigger.errorCode,
    ...(input.trigger.httpStatus !== undefined ? { triggerHttpStatus: input.trigger.httpStatus } : {}),
    outcome: input.summary.outcome,
    reason: input.summary.outcome === "unresolved" ? input.summary.reason : null,
    rechecksUsed: input.summary.rechecksUsed,
    newItemCount: input.summary.newItemCount,
    ...(input.summary.reason === "relist_failed" && input.listFailure ? { listFailure: input.listFailure } : {}),
    ...(input.summary.reason === "verify_unreadable" && input.verifyFailure ? { verifyFailure: input.verifyFailure } : {}),
    ...correlationFields(input.correlation),
  });
}

/** The upload answered with a file identity, but the stored content could not be confirmed. */
export function logReadbackUnconfirmed(input: {
  stage: "file_readback";
  route: string;
  reason: "checksum_mismatch" | "verify_unreadable";
  failure?: ZvooveFailureFields;
  correlation?: DocumentLogCorrelation;
}): void {
  emit("zvoove_document_readback_unconfirmed", {
    stage: input.stage,
    route: input.route,
    reason: input.reason,
    ...(input.failure ? { failure: input.failure } : {}),
    ...correlationFields(input.correlation),
  });
}

/**
 * A presence check that could not decide ("unknown"): the closed reason plus,
 * when a Zvoove call failed, its underlying category (rate_limited, timeout,
 * server_error, ...). `purpose` says which flow was checking.
 */
export function logPresenceUnknown(input: {
  purpose: "retry_guard" | "recovery_search" | "receipt_retry_guard" | "receipt_recovery";
  presence: PresenceResult;
  correlation?: DocumentLogCorrelation;
}): void {
  if (input.presence.outcome !== "unknown") {
    return;
  }
  emit("zvoove_presence_check_unknown", {
    purpose: input.purpose,
    reason: input.presence.reason,
    ...(input.presence.failure ? { failure: input.presence.failure } : {}),
    ...correlationFields(input.correlation),
  });
}

/**
 * The constructed Candidate V5 update request failed our own request schema.
 * Only schema field paths, Zod issue codes and received JSON types
 * (schema-issue-diagnostic.ts) — never a value, request body or identifier.
 */
export function logCandidateMappingValidationFailed(issues: SchemaIssue[]): void {
  emit("zvoove_candidate_mapping_validation_failed", { issues });
}
