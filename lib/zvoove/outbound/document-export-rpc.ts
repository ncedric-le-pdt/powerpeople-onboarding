import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { ZvooveErrorCode } from "../errors";

// Thin TypeScript wrappers over the T11 document-export database objects
// — mirrors export-claim-rpc.ts's own "no business logic here, only shape
// translation" discipline.

export type RecordDocumentExportResultInput = {
  claimToken: string;
  applicantId: string;
  applicantDocumentId: string;
  sha256Checksum: string;
  resolvedResourceType: "candidate" | "employee";
  resolvedResourceId: string;
  documentRoute: string;
  status: "success" | "failed" | "reconciliation_required";
  // Ticket T11.1 — the sanitized, closed ZvooveErrorCode vocabulary only
  // (see lib/zvoove/errors.ts). Never a raw response body, header,
  // applicant-derived value, filename, storage path, or checksum.
  errorCode?: ZvooveErrorCode;
  // Ticket T11.2 — the numeric HTTP status that produced errorCode, when
  // one is actually available (see the adapters' own notes on exactly
  // when it isn't). Pure protocol metadata — never a response body,
  // header, API key, or applicant-derived value. The RPC rejects this
  // being set on a 'success' row and rejects any value outside 100-599.
  errorHttpStatus?: number;
  zvooveKontaktId?: number;
  zvooveContactId?: number;
  zvooveContactDbId?: number;
};

/**
 * Records exactly one document's settled export outcome via
 * zvoove_export_record_document_result — fenced by the same claim token
 * the parent structured attempt is running under. Never throws; a
 * database-level rejection (stale/foreign claim, unowned document,
 * invalid input) is logged and reported as `recorded: false`, which the
 * orchestrator treats as its own reconciliation-worthy condition — a
 * document whose real Zvoove-side outcome is known but could not be
 * durably recorded must never be silently treated as if it succeeded.
 */
export async function recordDocumentExportResult(
  input: RecordDocumentExportResultInput,
): Promise<{ recorded: true; id: string } | { recorded: false }> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("zvoove_export_record_document_result", {
    p_claim_token: input.claimToken,
    p_applicant_id: input.applicantId,
    p_applicant_document_id: input.applicantDocumentId,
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
  });

  if (error) {
    console.error("zvoove_export_record_document_result_failed", { code: error.code ?? "UNKNOWN" });
    return { recorded: false };
  }

  const row = (data as { id: string }[] | null)?.[0];
  return row ? { recorded: true, id: row.id } : { recorded: false };
}

export type SettledDocumentExportKey = {
  applicantDocumentId: string;
  sha256Checksum: string;
  resolvedResourceType: "candidate" | "employee";
  resolvedResourceId: string;
  documentRoute: string;
};

export type SettledDocumentExport = {
  status: "success" | "reconciliation_required";
  zvooveKontaktId: number | null;
  zvooveContactId: number | null;
  zvooveContactDbId: number | null;
};

/**
 * Ticket T11 idempotency check: has this EXACT (document version,
 * resolved target, route) combination already settled at 'success' or
 * 'reconciliation_required'? A plain SELECT against the SELECT-granted
 * applicant_zvoove_document_exports table — no RPC needed for a read,
 * matching this project's own established convention for this audit
 * table's twin (applicant_zvoove_export_attempts).
 *
 * Returns the most recently settled row when more than one somehow
 * exists (should not happen given the settled-identity unique index, but
 * `.order(...).limit(1)` is a harmless, defensive read regardless).
 */
export async function findSettledDocumentExport(
  key: SettledDocumentExportKey,
): Promise<SettledDocumentExport | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("applicant_zvoove_document_exports")
    .select("status, zvoove_kontakt_id, zvoove_contact_id, zvoove_contact_db_id")
    .eq("applicant_document_id", key.applicantDocumentId)
    .eq("sha256_checksum", key.sha256Checksum)
    .eq("resolved_resource_type", key.resolvedResourceType)
    .eq("resolved_resource_id", key.resolvedResourceId)
    .eq("document_route", key.documentRoute)
    .in("status", ["success", "reconciliation_required"])
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    console.error("find_settled_document_export_failed", { code: error.code ?? "UNKNOWN" });
    return null;
  }
  if (!data) {
    return null;
  }

  return {
    status: data.status as "success" | "reconciliation_required",
    zvooveKontaktId: data.zvoove_kontakt_id,
    zvooveContactId: data.zvoove_contact_id,
    zvooveContactDbId: data.zvoove_contact_db_id,
  };
}

export type ExportableDocument = {
  requirementId: string;
  documentType: string;
  isRequired: boolean;
  documentId: string | null;
  status: "pending_upload" | "uploaded" | "verified" | "rejected" | null;
};

/**
 * Reads the current document/requirement state for one applicant via
 * office_get_applicant_documents (branch-checked, SECURITY DEFINER) —
 * the same RPC the Office applicant-detail page already uses. Reused
 * here rather than duplicated so the T11 eligibility gate always sees
 * exactly the same "current" definition (status <> 'superseded') as
 * every other Office-facing surface.
 */
export async function getApplicantDocumentsForExport(
  applicantId: string,
  officeBranch: string,
): Promise<ExportableDocument[] | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_applicant_documents", {
    p_applicant_id: applicantId,
    p_office_branch: officeBranch,
  });

  if (error) {
    console.error("office_get_applicant_documents_failed", { code: error.code ?? "UNKNOWN" });
    return null;
  }

  const rows = (data ?? []) as {
    requirement_id: string;
    document_type: string;
    is_required: boolean;
    document_id: string | null;
    status: "pending_upload" | "uploaded" | "verified" | "rejected" | null;
  }[];

  return rows.map((row) => ({
    requirementId: row.requirement_id,
    documentType: row.document_type,
    isRequired: row.is_required,
    documentId: row.document_id,
    status: row.status,
  }));
}

/**
 * Ids of this applicant's document versions that Lohn has rejected
 * (lohn_document_checks). Such a version keeps its Office status
 * 'verified' for the history, so the export must never infer
 * eligibility from that status alone. Returns null on any lookup failure
 * — the caller treats that as "cannot prove eligibility" and exports
 * nothing (fail closed).
 *
 * Race safety lives in the database: lohn_reject_document_and_request_
 * replacement refuses while a live export claim exists for the
 * applicant, and this lookup runs only while the export holds its claim.
 */
export async function getLohnRejectedDocumentIds(applicantId: string): Promise<Set<string> | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("lohn_document_checks")
    .select("applicant_document_id")
    .eq("applicant_id", applicantId)
    .eq("decision", "rejected");

  if (error) {
    console.error("lohn_document_checks_lookup_failed", { code: error.code ?? "UNKNOWN" });
    return null;
  }

  return new Set((data ?? []).map((row: { applicant_document_id: string }) => row.applicant_document_id));
}
