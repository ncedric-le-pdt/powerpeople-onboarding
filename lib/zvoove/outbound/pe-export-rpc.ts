import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

// Thin wrappers over the belehrung_pe_exports ledger and policy functions (migration 20261120140000). Shape
// translation only: no business logic and never a raw error text.

export type PeExportStatus = "pending" | "in_flight" | "exported" | "failed" | "reconciliation_required";

/** Where the PDF goes: 'pe' (Personalunterlagen Eintritt, preferred) or 'si' (Sicherheit / Datenschutz, approved alternative). */
export type PeDestinationKind = "pe" | "si";

export type PeBlockReason =
  | "identity_mismatch"
  | "identity_unverified"
  | "identity_name_match_unconfirmed"
  | "identity_unresolvable"
  | "identity_not_matching"
  | "identity_transition_evidence_required"
  | "identity_not_recorded"
  | "identity_unavailable"
  | "document_unreadable"
  | "file_too_large"
  | "employee_unresolved";

export type PeExportRow = {
  id: string;
  documentId: string;
  applicantId: string;
  status: PeExportStatus;
  attempts: number;
  zvooveEmployeeId: string | null;
  categoryId: string | null;
  destinationKind: PeDestinationKind | null;
  pdfSha256: string | null;
  byteSize: number | null;
  zvooveContactId: number | null;
  zvooveContactDbId: number | null;
};

type LedgerRow = {
  id: string;
  document_id: string;
  applicant_id: string;
  status: string;
  attempts: number;
  zvoove_employee_id: string | null;
  category_id: string | null;
  destination_kind: string | null;
  pdf_sha256: string | null;
  byte_size: number | null;
  zvoove_contact_id: number | null;
  zvoove_contact_db_id: number | null;
};

const COLUMNS =
  "id, document_id, applicant_id, status, attempts, zvoove_employee_id, category_id, destination_kind, pdf_sha256, byte_size, zvoove_contact_id, zvoove_contact_db_id";

function mapRow(r: LedgerRow): PeExportRow {
  return {
    id: r.id,
    documentId: r.document_id,
    applicantId: r.applicant_id,
    status: r.status as PeExportStatus,
    attempts: r.attempts,
    zvooveEmployeeId: r.zvoove_employee_id,
    categoryId: r.category_id,
    destinationKind: r.destination_kind as PeDestinationKind | null,
    pdfSha256: r.pdf_sha256,
    byteSize: r.byte_size,
    zvooveContactId: r.zvoove_contact_id,
    zvooveContactDbId: r.zvoove_contact_db_id,
  };
}

async function count(fn: string, args: Record<string, unknown>): Promise<number | "error"> {
  const { data, error } = await createAdminClient().rpc(fn, args);
  if (error) {
    console.error(`${fn}_failed`, { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  return typeof data === "number" ? data : 0;
}

export const enqueuePeExports = () => count("internal_belehrung_pe_enqueue", {});
export const sweepStalePeExports = (staleMinutes: number) =>
  count("internal_belehrung_pe_sweep_stale", { p_stale_minutes: staleMinutes });

export async function listClaimablePeExports(maxAttempts: number, limit: number): Promise<PeExportRow[] | "error"> {
  const { data, error } = await createAdminClient()
    .from("belehrung_pe_exports")
    .select(COLUMNS)
    .or(`status.eq.pending,and(status.eq.failed,attempts.lt.${maxAttempts})`)
    .order("created_at", { ascending: true })
    .limit(limit);
  if (error) {
    console.error("pe_export_list_claimable_failed", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  return ((data ?? []) as LedgerRow[]).map(mapRow);
}

export async function listReconciliationPeExports(limit: number): Promise<PeExportRow[] | "error"> {
  const { data, error } = await createAdminClient()
    .from("belehrung_pe_exports")
    .select(COLUMNS)
    .eq("status", "reconciliation_required")
    .order("created_at", { ascending: true })
    .limit(limit);
  if (error) {
    console.error("pe_export_list_reconciliation_failed", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  return ((data ?? []) as LedgerRow[]).map(mapRow);
}

export type PePolicy = {
  cutoffAt: string | null;
  categoryId: string | null;
  destinationKind: PeDestinationKind | null;
};

/** The effective audited policy. "error" fails closed. */
export async function getPePolicy(): Promise<PePolicy | "error"> {
  const { data, error } = await createAdminClient().rpc("internal_belehrung_pe_policy");
  if (error) {
    console.error("pe_export_policy_read_failed", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  const row = (data as { cutoff_at: string | null; category_id: string | null; destination_kind: string | null }[] | null)?.[0];
  return {
    cutoffAt: row?.cutoff_at ?? null,
    categoryId: row?.category_id ?? null,
    destinationKind: (row?.destination_kind as PeDestinationKind | null | undefined) ?? null,
  };
}

export async function noteBlockPeExport(exportId: string, reason: PeBlockReason | null): Promise<void> {
  const { error } = await createAdminClient().rpc("internal_belehrung_pe_note_block", {
    p_export_id: exportId,
    p_reason: reason,
  });
  if (error) console.error("internal_belehrung_pe_note_block_failed", { code: error.code ?? "UNKNOWN" });
}

export async function claimPeExport(input: {
  exportId: string;
  zvooveEmployeeId: string;
  destinationKind: PeDestinationKind;
  categoryId: string;
  pdfSha256: string;
  byteSize: number;
  requestFingerprint: string;
  maxAttempts: number;
}): Promise<{ claimToken: string } | null | "error"> {
  const { data, error } = await createAdminClient().rpc("internal_belehrung_pe_claim", {
    p_export_id: input.exportId,
    p_zvoove_employee_id: input.zvooveEmployeeId,
    p_destination_kind: input.destinationKind,
    p_category_id: input.categoryId,
    p_pdf_sha256: input.pdfSha256,
    p_byte_size: input.byteSize,
    p_request_fingerprint: input.requestFingerprint,
    p_max_attempts: input.maxAttempts,
  });
  if (error) {
    console.error("internal_belehrung_pe_claim_failed", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  const row = (data as { claim_token: string }[] | null)?.[0];
  return row ? { claimToken: row.claim_token } : null;
}

/** `claimToken: null` is the reconciliation path (reconciliation_required -> exported). Never throws. */
export async function finalizePeExport(input: {
  exportId: string;
  claimToken: string | null;
  contactId: number;
  contactDbId: number;
}): Promise<boolean> {
  const { error } = await createAdminClient().rpc("internal_belehrung_pe_finalize", {
    p_export_id: input.exportId,
    p_claim_token: input.claimToken,
    p_contact_id: input.contactId,
    p_contact_db_id: input.contactDbId,
  });
  if (error) {
    console.error("internal_belehrung_pe_finalize_failed", { code: error.code ?? "UNKNOWN" });
    return false;
  }
  return true;
}

export async function failPeExport(input: {
  exportId: string;
  claimToken: string;
  status: "failed" | "reconciliation_required";
  errorCode: string;
  contactId?: number;
  contactDbId?: number;
}): Promise<boolean> {
  const { error } = await createAdminClient().rpc("internal_belehrung_pe_fail", {
    p_export_id: input.exportId,
    p_claim_token: input.claimToken,
    p_status: input.status,
    p_error_code: input.errorCode,
    p_contact_id: input.contactId ?? null,
    p_contact_db_id: input.contactDbId ?? null,
  });
  if (error) {
    console.error("internal_belehrung_pe_fail_failed", { code: error.code ?? "UNKNOWN" });
    return false;
  }
  return true;
}
