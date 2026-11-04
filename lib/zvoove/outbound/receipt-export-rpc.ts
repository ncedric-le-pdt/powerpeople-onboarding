import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { mapReceiptRow, toStoredRef, type ReceiptRow, type StoredReceiptRef } from "@/lib/receipt/receipt-view";
import type { ZvooveErrorCode } from "../errors";
import type { DocumentFailureStage } from "./errors";

// Thin wrappers over the receipt-specific export database objects (migration
// 20261029090000): the Einreichungsnachweis twin of document-export-rpc.ts. Same discipline: no
// business logic here, only shape translation; never a raw error text.

export type ReceiptForExport = {
  ref: StoredReceiptRef;
  exportState: "not_exported" | "exported" | "failed" | "reconciliation_required";
};

/**
 * The applicant's finalized receipt (branch-checked through office_get_submission_receipt).
 * `null` = nothing to export: a legacy applicant without a receipt, or a wrong-branch applicant.
 * `"not_ready"` = a receipt is expected but not generated yet (pending / generating / failed): the
 * caller reports it, it is never "nothing to do". `"error"` = the read itself failed (an issue too).
 */
export async function getFinalizedReceiptForExport(
  applicantId: string,
  officeBranch: string,
): Promise<ReceiptForExport | null | "not_ready" | "error"> {
  const { data, error } = await createAdminClient().rpc("office_get_submission_receipt", {
    p_applicant_id: applicantId,
    p_office_branch: officeBranch,
  });
  if (error) {
    console.error("office_get_submission_receipt_failed", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  const row = ((data ?? []) as ReceiptRow[])[0];
  const view = row ? mapReceiptRow(row) : null;
  if (!row || !view) return null;
  if (view.state === "pending" || view.state === "generating" || view.state === "failed") return "not_ready";
  const ref = toStoredRef(applicantId, row);
  if (!ref) return null;
  const exportState = (mapReceiptRow(row)?.exportState ?? "not_exported") as ReceiptForExport["exportState"];
  return { ref, exportState };
}

export type ReceiptExportKey = {
  submissionReceiptId: string;
  sha256Checksum: string;
  resolvedResourceType: "candidate" | "employee";
  resolvedResourceId: string;
  documentRoute: string;
};

export type SettledReceiptExport = {
  status: "success" | "reconciliation_required";
  zvooveContactId: number | null;
  zvooveContactDbId: number | null;
};

/** Has this EXACT (receipt, checksum, target, route) already settled? Plain SELECT, like the document twin. */
export async function findSettledReceiptExport(key: ReceiptExportKey): Promise<SettledReceiptExport | null | "error"> {
  const { data, error } = await createAdminClient()
    .from("applicant_zvoove_document_exports")
    .select("status, zvoove_contact_id, zvoove_contact_db_id")
    .eq("submission_receipt_id", key.submissionReceiptId)
    .eq("sha256_checksum", key.sha256Checksum)
    .eq("resolved_resource_type", key.resolvedResourceType)
    .eq("resolved_resource_id", key.resolvedResourceId)
    .eq("document_route", key.documentRoute)
    .in("status", ["success", "reconciliation_required"])
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    console.error("find_settled_receipt_export_failed", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  return data
    ? {
        status: data.status as "success" | "reconciliation_required",
        zvooveContactId: data.zvoove_contact_id,
        zvooveContactDbId: data.zvoove_contact_db_id,
      }
    : null;
}

/** Same rule as hasPriorUploadAttempt: an earlier attempt MAY have left a file in Zvoove. Fails closed. */
export async function hasPriorReceiptUploadAttempt(key: ReceiptExportKey): Promise<boolean> {
  const { data, error } = await createAdminClient()
    .from("applicant_zvoove_document_exports")
    .select("status, failure_stage, reconciliation_outcome")
    .eq("submission_receipt_id", key.submissionReceiptId)
    .eq("sha256_checksum", key.sha256Checksum)
    .eq("resolved_resource_type", key.resolvedResourceType)
    .eq("resolved_resource_id", key.resolvedResourceId)
    .eq("document_route", key.documentRoute)
    .neq("status", "success");
  if (error) {
    console.error("has_prior_receipt_upload_attempt_failed", { code: error.code ?? "UNKNOWN" });
    return true;
  }
  return (data ?? []).some(
    (row: { status: string; failure_stage: string | null; reconciliation_outcome: string | null }) =>
      row.status === "reconciliation_required" ||
      row.failure_stage === "file_upload" ||
      row.failure_stage === "file_readback" ||
      row.reconciliation_outcome !== null,
  );
}

export type RecordReceiptExportResultInput = ReceiptExportKey & {
  claimToken: string;
  applicantId: string;
  status: "success" | "failed" | "reconciliation_required";
  errorCode?: ZvooveErrorCode;
  errorHttpStatus?: number;
  zvooveKontaktId?: number;
  zvooveContactId?: number;
  zvooveContactDbId?: number;
  failureStage?: DocumentFailureStage;
  fileSizeBytes?: number;
};

/** Never throws; `recorded: false` is treated by the caller as reconciliation-worthy, never as success. */
export async function recordReceiptExportResult(
  input: RecordReceiptExportResultInput,
): Promise<{ recorded: true; id: string } | { recorded: false }> {
  const { data, error } = await createAdminClient().rpc("zvoove_export_record_receipt_result", {
    p_claim_token: input.claimToken,
    p_applicant_id: input.applicantId,
    p_submission_receipt_id: input.submissionReceiptId,
    p_sha256_checksum: input.sha256Checksum,
    p_resolved_resource_type: input.resolvedResourceType,
    p_resolved_resource_id: input.resolvedResourceId,
    p_document_route: input.documentRoute,
    p_status: input.status,
    p_error_code: input.errorCode ?? null,
    p_error_http_status: input.errorHttpStatus ?? null,
    p_zvoove_kontakt_id: input.zvooveKontaktId ?? null,
    p_zvoove_contact_id: input.zvooveContactId ?? null,
    p_zvoove_contact_db_id: input.zvooveContactDbId ?? null,
    p_failure_stage: input.failureStage ?? null,
    p_file_size_bytes: input.fileSizeBytes ?? null,
  });
  if (error) {
    console.error("zvoove_export_record_receipt_result_failed", { code: error.code ?? "UNKNOWN" });
    return { recorded: false };
  }
  const row = (data as { id: string }[] | null)?.[0];
  return row ? { recorded: true, id: row.id } : { recorded: false };
}

export type ResolveReceiptByEvidenceInput = ReceiptExportKey & {
  claimToken: string;
  applicantId: string;
  resolvedBy: string;
  note: string;
} & (
    | { outcome: "attested_absent" }
    | { outcome: "adopted_existing"; zvooveContactId: number; zvooveContactDbId: number; zvooveKontaktId?: number }
  );

export type ResolveReceiptByEvidenceResult =
  | { resolved: true; resolution: "released" | "adopted" }
  | { resolved: false; reason: "too_recent" | "not_awaiting" | "rejected" };

export async function resolveReceiptExportByEvidence(
  input: ResolveReceiptByEvidenceInput,
): Promise<ResolveReceiptByEvidenceResult> {
  const { data, error } = await createAdminClient().rpc("zvoove_resolve_receipt_export_by_evidence", {
    p_claim_token: input.claimToken,
    p_applicant_id: input.applicantId,
    p_submission_receipt_id: input.submissionReceiptId,
    p_sha256_checksum: input.sha256Checksum,
    p_resolved_resource_type: input.resolvedResourceType,
    p_resolved_resource_id: input.resolvedResourceId,
    p_document_route: input.documentRoute,
    p_resolved_by: input.resolvedBy,
    p_outcome: input.outcome,
    p_note: input.note,
    p_zvoove_kontakt_id: input.outcome === "adopted_existing" ? (input.zvooveKontaktId ?? null) : null,
    p_zvoove_contact_id: input.outcome === "adopted_existing" ? input.zvooveContactId : null,
    p_zvoove_contact_db_id: input.outcome === "adopted_existing" ? input.zvooveContactDbId : null,
  });
  if (error) {
    console.error("zvoove_resolve_receipt_export_by_evidence_failed", { code: error.code ?? "UNKNOWN" });
    if (error.code === "P0006") return { resolved: false, reason: "too_recent" };
    if (error.code === "P0003") return { resolved: false, reason: "not_awaiting" };
    return { resolved: false, reason: "rejected" };
  }
  const row = (data as { resolution: string }[] | null)?.[0];
  if (row?.resolution === "released" || row?.resolution === "adopted") {
    return { resolved: true, resolution: row.resolution };
  }
  return { resolved: false, reason: "rejected" };
}
