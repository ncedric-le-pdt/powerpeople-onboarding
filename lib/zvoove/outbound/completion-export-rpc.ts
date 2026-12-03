import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Branch } from "@/lib/data/branches";

// Thin wrappers over the belehrung_completion_exports ledger functions (migration 20261120160000). Shape
// translation only: no business logic and never a raw error text.

export type CompletionExportStatus =
  | "pending"
  | "in_flight"
  | "exported"
  | "blocked_employee"
  | "blocked_identity"
  | "failed"
  | "reconciliation_required"
  | "manually_resolved";

export type CompletionBlockReason =
  | "employee_converted"
  | "identity_mismatch"
  | "identity_unverified"
  | "identity_name_match_unconfirmed"
  | "identity_unresolvable"
  | "identity_not_recorded"
  | "identity_transition_evidence_required"
  | "identity_no_link"
  | "identity_check_failed";

export type CompletionExportMode = "upload" | "reconcile";

export type DueCompletionExport = { exportId: string; documentId: string; mode: CompletionExportMode };

export type CompletionExportRow = {
  id: string;
  documentId: string;
  applicantId: string;
  pdfSha256: string;
  byteSize: number;
  status: CompletionExportStatus;
  attempts: number;
};

function logFailure(name: string, error: { code?: string } | null): void {
  console.error(name, { code: error?.code ?? "UNKNOWN" });
}

/** The ledger row id (new or existing) for a FINALIZED document; null = nothing to queue; "error" = failed. */
export async function enqueueCompletionExport(documentId: string): Promise<string | null | "error"> {
  const { data, error } = await createAdminClient().rpc("internal_belehrung_cexp_enqueue", { p_document_id: documentId });
  if (error) {
    logFailure("belehrung_completion_export_enqueue_failed", error);
    return "error";
  }
  return typeof data === "string" ? data : null;
}

export async function enqueueCompletionExportsSince(since: Date): Promise<number | "error"> {
  const { data, error } = await createAdminClient().rpc("internal_belehrung_cexp_enqueue_since", { p_since: since.toISOString() });
  if (error) {
    logFailure("belehrung_completion_export_enqueue_since_failed", error);
    return "error";
  }
  return typeof data === "number" ? data : 0;
}

export async function listDueCompletionExports(input: {
  limit: number;
  maxAttempts: number;
  maxReconcileAttempts: number;
}): Promise<DueCompletionExport[] | "error"> {
  const { data, error } = await createAdminClient().rpc("internal_belehrung_cexp_list_due", {
    p_limit: input.limit,
    p_max_attempts: input.maxAttempts,
    p_max_reconcile_attempts: input.maxReconcileAttempts,
  });
  if (error) {
    logFailure("belehrung_completion_export_list_due_failed", error);
    return "error";
  }
  return ((data ?? []) as { export_id: string; document_id: string; mode: string }[]).map((r) => ({
    exportId: r.export_id,
    documentId: r.document_id,
    mode: r.mode === "reconcile" ? "reconcile" : "upload",
  }));
}

export async function getCompletionExportRow(exportId: string): Promise<CompletionExportRow | null | "error"> {
  const { data, error } = await createAdminClient()
    .from("belehrung_completion_exports")
    .select("id, document_id, applicant_id, pdf_sha256, byte_size, status, attempts")
    .eq("id", exportId)
    .maybeSingle();
  if (error) {
    logFailure("belehrung_completion_export_read_failed", error);
    return "error";
  }
  if (!data) return null;
  return {
    id: data.id,
    documentId: data.document_id,
    applicantId: data.applicant_id,
    pdfSha256: data.pdf_sha256,
    byteSize: data.byte_size,
    status: data.status as CompletionExportStatus,
    attempts: data.attempts,
  };
}

/** The claim token, or null when the row is not claimable now (claimed elsewhere, settled, backoff). */
export async function claimCompletionExport(input: {
  exportId: string;
  mode: CompletionExportMode;
  maxAttempts: number;
}): Promise<{ claimToken: string } | null | "error"> {
  const { data, error } = await createAdminClient().rpc("internal_belehrung_cexp_claim", {
    p_export_id: input.exportId,
    p_mode: input.mode,
    p_max_attempts: input.maxAttempts,
  });
  if (error) {
    logFailure("belehrung_completion_export_claim_failed", error);
    return "error";
  }
  const row = ((data ?? []) as { claim_token: string }[])[0];
  return row ? { claimToken: row.claim_token } : null;
}

/** false = the claim is gone: the caller must not write to zvoove. */
export async function markCompletionUploadStarted(exportId: string, claimToken: string): Promise<boolean> {
  const { error } = await createAdminClient().rpc("internal_belehrung_cexp_mark_upload_started", {
    p_export_id: exportId,
    p_claim_token: claimToken,
  });
  if (error) {
    logFailure("belehrung_completion_export_mark_started_failed", error);
    return false;
  }
  return true;
}

export async function finalizeCompletionExport(input: {
  exportId: string;
  claimToken: string;
  contactId: number;
  contactDbId: number;
  kontaktId: number | null;
}): Promise<boolean> {
  const { error } = await createAdminClient().rpc("internal_belehrung_cexp_finalize", {
    p_export_id: input.exportId,
    p_claim_token: input.claimToken,
    p_contact_id: input.contactId,
    p_contact_db_id: input.contactDbId,
    p_kontakt_id: input.kontaktId,
  });
  if (error) {
    logFailure("belehrung_completion_export_finalize_failed", error);
    return false;
  }
  return true;
}

export async function settleCompletionExport(input: {
  exportId: string;
  claimToken: string;
  status: "pending" | "failed" | "blocked_employee" | "blocked_identity" | "reconciliation_required";
  errorCode: string;
  blockReason?: CompletionBlockReason | null;
  retryMinutes?: number;
}): Promise<boolean> {
  const { error } = await createAdminClient().rpc("internal_belehrung_cexp_settle", {
    p_export_id: input.exportId,
    p_claim_token: input.claimToken,
    p_status: input.status,
    p_error_code: input.errorCode,
    p_block_reason: input.blockReason ?? null,
    p_retry_minutes: input.retryMinutes ?? 0,
  });
  if (error) {
    logFailure("belehrung_completion_export_settle_failed", error);
    return false;
  }
  return true;
}

export async function sweepStaleCompletionExports(staleMinutes: number): Promise<number | "error"> {
  const { data, error } = await createAdminClient().rpc("internal_belehrung_cexp_sweep_stale", { p_stale_minutes: staleMinutes });
  if (error) {
    logFailure("belehrung_completion_export_sweep_failed", error);
    return "error";
  }
  return typeof data === "number" ? data : 0;
}

// ------------------------------------------------------------------ Office

export type OfficeCompletionExport = {
  status: CompletionExportStatus;
  blockReason: CompletionBlockReason | null;
  lastErrorCode: string | null;
  attempts: number;
  lastAttemptAt: string | null;
  exportedAt: string | null;
  canRetry: boolean;
};

/** null = no export row (yet) or no access; the branch check happens in the database. */
export async function getOfficeCompletionExport(applicantId: string, branch: Branch): Promise<OfficeCompletionExport | null> {
  const { data, error } = await createAdminClient().rpc("office_get_belehrung_completion_export", {
    p_applicant_id: applicantId,
    p_office_branch: branch,
  });
  if (error) {
    logFailure("office_get_belehrung_completion_export_failed", error);
    return null;
  }
  const r = ((data ?? []) as {
    status: string;
    block_reason: string | null;
    last_error_code: string | null;
    attempts: number;
    last_attempt_at: string | null;
    exported_at: string | null;
    can_retry: boolean;
  }[])[0];
  if (!r) return null;
  return {
    status: r.status as CompletionExportStatus,
    blockReason: r.block_reason as CompletionBlockReason | null,
    lastErrorCode: r.last_error_code,
    attempts: r.attempts,
    lastAttemptAt: r.last_attempt_at,
    exportedAt: r.exported_at,
    canRetry: r.can_retry === true,
  };
}

export async function retryOfficeCompletionExportRow(applicantId: string, branch: Branch): Promise<"requeued" | "not_retryable" | "error"> {
  const { data, error } = await createAdminClient().rpc("office_retry_belehrung_completion_export", {
    p_applicant_id: applicantId,
    p_office_branch: branch,
  });
  if (error) {
    logFailure("office_retry_belehrung_completion_export_failed", error);
    return "error";
  }
  return data === "requeued" ? "requeued" : "not_retryable";
}
