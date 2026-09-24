import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Branch } from "@/lib/data/branches";
import { DOCUMENT_REQUIREMENT_DEFINITIONS } from "@/lib/onboarding/document-requirements";

const GENERIC_ERROR_MESSAGE = "Failed to load office Zvoove export history";

// Same local Map-from-canonical-catalog pattern already established in
// several other Office/reminder files (e.g. lib/applicants/reminder-service.ts) —
// not a shared label-lookup module, matching this project's own
// per-file convention.
const DOCUMENT_TYPE_LABELS = new Map(
  DOCUMENT_REQUIREMENT_DEFINITIONS.map((definition) => [definition.documentType, definition.label]),
);

function formatDocumentTypeLabel(documentType: string | null): string {
  if (!documentType) {
    return "Unbekanntes Dokument";
  }
  return DOCUMENT_TYPE_LABELS.get(documentType) ?? documentType;
}

/**
 * Same ownership check as isApplicantInOfficeBranch in
 * lib/applicants/reminder-service.ts — deliberately re-implemented
 * locally rather than imported, matching this codebase's own
 * established "small local helper per consuming file" convention (no
 * shared cross-feature branch-check module exists). Fails closed
 * (false) on both "no such applicant" and a genuine query error.
 */
async function isApplicantInOfficeBranch(
  supabase: SupabaseClient,
  applicantId: string,
  officeBranch: Branch,
): Promise<boolean> {
  const { data, error } = await supabase
    .from("applicant_profiles")
    .select("branch")
    .eq("applicant_id", applicantId)
    .maybeSingle();

  if (error) {
    console.error("Failed to load applicant branch for Zvoove export history access check", {
      code: error.code ?? "UNKNOWN",
    });
    return false;
  }

  return data?.branch === officeBranch;
}

export type ZvooveExportAttemptStatus =
  | "pending"
  | "success"
  | "already_current"
  | "verification_failed"
  | "failed"
  | "partial_success";

export type ZvooveDocumentExportStatus = "pending" | "success" | "failed" | "reconciliation_required";

export type ZvooveDocumentExportEntry = {
  documentExportId: string;
  documentTypeLabel: string;
  route: string;
  status: ZvooveDocumentExportStatus;
  errorCode: string | null;
  errorHttpStatus: number | null;
  createdAt: string;
};

export type ZvooveExportAttemptEntry = {
  attemptId: string;
  createdAt: string;
  status: ZvooveExportAttemptStatus;
  /** Already the safe, non-secret Personalnummer column — never the raw Zvoove resource id/type or claim token. */
  personalnummer: string;
  errorCode: string | null;
  documents: ZvooveDocumentExportEntry[];
};

type ExportAttemptRow = {
  id: string;
  created_at: string;
  status: ZvooveExportAttemptStatus;
  personalnummer: string;
  error_code: string | null;
};

type DocumentExportRow = {
  id: string;
  export_attempt_id: string;
  applicant_document_id: string;
  document_route: string;
  status: ZvooveDocumentExportStatus;
  error_code: string | null;
  error_http_status: number | null;
  created_at: string;
};

/**
 * Office-facing read of Zvoove export activity for one applicant —
 * the audit-trail counterpart to lib/office/zvoove-export-service.ts's
 * requestZvooveExport (which triggers a new attempt). Deliberately a
 * plain, branch-checked service-role read rather than a new RPC/
 * migration: applicant_zvoove_export_attempts/applicant_zvoove_document_exports
 * already grant service_role full SELECT (confirmed directly against
 * production), and both tables have RLS enabled with zero policies, so
 * this data is only ever reachable through this server-only,
 * session-gated path — never a client-side query.
 *
 * Never exposes: claim_token, resolved_resource_type/resolved_*_resource_id,
 * zvoove_kontakt_id/zvoove_contact_id/zvoove_contact_db_id,
 * sha256_checksum, applicant_document_id, or initiated_by — only what
 * this ticket's Office UI explicitly needs. personalnummer, the raw
 * status/error_code/error_http_status values, and the Zvoove route
 * (AE/GB/IS/PA) are shown deliberately, per this feature's own
 * explicit requirement, unlike the narrower vocabulary
 * OfficeZvooveExportResult exposes for the live export button's result banner.
 */
export async function getOfficeApplicantZvooveExportHistory(
  applicantId: string,
  officeBranch: Branch,
): Promise<ZvooveExportAttemptEntry[]> {
  const supabase = createAdminClient();

  const inBranch = await isApplicantInOfficeBranch(supabase, applicantId, officeBranch);
  if (!inBranch) {
    console.error("Failed to load office Zvoove export history", { code: "BRANCH_MISMATCH" });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  const { data: attempts, error: attemptsError } = await supabase
    .from("applicant_zvoove_export_attempts")
    .select("id, created_at, status, personalnummer, error_code")
    .eq("applicant_id", applicantId)
    .order("created_at", { ascending: false });

  if (attemptsError) {
    console.error("Failed to load office Zvoove export history", { code: attemptsError.code ?? "UNKNOWN" });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  const attemptRows = (attempts ?? []) as ExportAttemptRow[];
  if (attemptRows.length === 0) {
    return [];
  }

  const attemptIds = attemptRows.map((row) => row.id);

  const { data: documentExports, error: documentExportsError } = await supabase
    .from("applicant_zvoove_document_exports")
    .select("id, export_attempt_id, applicant_document_id, document_route, status, error_code, error_http_status, created_at")
    .in("export_attempt_id", attemptIds)
    .order("created_at", { ascending: true });

  if (documentExportsError) {
    console.error("Failed to load office Zvoove export history", { code: documentExportsError.code ?? "UNKNOWN" });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  const documentExportRows = (documentExports ?? []) as DocumentExportRow[];
  const documentIds = [...new Set(documentExportRows.map((row) => row.applicant_document_id))];

  let documentTypeById = new Map<string, string>();
  if (documentIds.length > 0) {
    const { data: documents, error: documentsError } = await supabase
      .from("applicant_documents")
      .select("id, document_type")
      .in("id", documentIds);

    if (documentsError) {
      console.error("Failed to load office Zvoove export history", { code: documentsError.code ?? "UNKNOWN" });
      throw new Error(GENERIC_ERROR_MESSAGE);
    }

    documentTypeById = new Map((documents ?? []).map((doc) => [doc.id as string, doc.document_type as string]));
  }

  const documentsByAttempt = new Map<string, ZvooveDocumentExportEntry[]>();
  for (const row of documentExportRows) {
    const list = documentsByAttempt.get(row.export_attempt_id) ?? [];
    list.push({
      documentExportId: row.id,
      documentTypeLabel: formatDocumentTypeLabel(documentTypeById.get(row.applicant_document_id) ?? null),
      route: row.document_route,
      status: row.status,
      errorCode: row.error_code,
      errorHttpStatus: row.error_http_status,
      createdAt: row.created_at,
    });
    documentsByAttempt.set(row.export_attempt_id, list);
  }

  return attemptRows.map((row) => ({
    attemptId: row.id,
    createdAt: row.created_at,
    status: row.status,
    personalnummer: row.personalnummer,
    errorCode: row.error_code,
    documents: documentsByAttempt.get(row.id) ?? [],
  }));
}

// Label-formatting for these two statuses lives in
// lib/office/applicant-detail-labels.ts instead of here — that module
// has no "server-only" import and is already this codebase's
// established home for Office display-label formatting, so the
// "use client" ExportHistoryDialog can import the formatters directly
// without pulling this file's own server-only data-fetching code (and
// its admin Supabase client) into a client bundle. See that file for
// formatZvooveAttemptStatusLabel/formatZvooveDocumentExportStatusLabel.
