import "server-only";
import { staffCombinedDocumentLabel, staffDocumentLabel, toDocumentSide, type DocumentSide } from "@/lib/onboarding/document-sides";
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

/** The system-generated Einreichungsnachweis shows up in the history under its own name. */
export const RECEIPT_HISTORY_TYPE = "submission_receipt";

/** `side`: the file's side; "combined": one PDF made of Vorseite + Rückseite. */
function formatDocumentTypeLabel(documentType: string | null, side: DocumentSide | "combined" | null = null): string {
  if (documentType === RECEIPT_HISTORY_TYPE) {
    return "Einreichungsnachweis";
  }
  if (!documentType) {
    return "Unbekanntes Dokument";
  }
  const label = DOCUMENT_TYPE_LABELS.get(documentType) ?? documentType;
  return side === "combined" ? staffCombinedDocumentLabel(label) : staffDocumentLabel(label, side);
}

type ExportIdentityRow = {
  id: string;
  applicant_document_id: string | null;
  sha256_checksum: string;
  resolved_resource_type: string;
  resolved_resource_id: string;
  document_route: string;
};

const identityKey = (row: {
  applicant_document_id?: string;
  anchor_document_id?: string;
  sha256_checksum?: string;
  combined_checksum?: string;
  resolved_resource_type: string;
  resolved_resource_id: string;
  document_route: string;
}) =>
  [
    row.applicant_document_id ?? row.anchor_document_id,
    row.sha256_checksum ?? row.combined_checksum,
    row.resolved_resource_type,
    row.resolved_resource_id,
    row.document_route,
  ].join("|");

/**
 * Ids of the document-export rows that are one combined Vorseite + Rückseite
 * PDF (they have source documents recorded) — display only, so any failure
 * just means the plain label is shown.
 */
async function loadCombinedExportIds(supabase: SupabaseClient, allRows: ExportIdentityRow[]): Promise<Set<string>> {
  const combined = new Set<string>();
  const rows = allRows.filter((row): row is ExportIdentityRow & { applicant_document_id: string } => row.applicant_document_id !== null);
  if (rows.length === 0) {
    return combined;
  }
  try {
    const { data } = await supabase
      .from("applicant_zvoove_document_export_sources")
      .select("anchor_document_id, combined_checksum, resolved_resource_type, resolved_resource_id, document_route")
      .in("anchor_document_id", [...new Set(rows.map((row) => row.applicant_document_id))]);
    const keys = new Set((data ?? []).map((row) => identityKey(row)));
    for (const row of rows) {
      if (keys.has(identityKey(row))) {
        combined.add(row.id);
      }
    }
  } catch {
    // display-only enrichment
  }
  return combined;
}

/**
 * Front/back side of the document behind each document-export row — display
 * only. The attempt RPC does not return it, so it is read with two plain
 * selects; any failure just means no side label is shown.
 */
async function loadSidesByDocumentExportId(
  supabase: ReturnType<typeof createAdminClient>,
  documentExportIds: string[],
): Promise<Map<string, DocumentSide | "combined" | null>> {
  const result = new Map<string, DocumentSide | "combined" | null>();
  if (documentExportIds.length === 0) {
    return result;
  }
  try {
    const { data: exportRows } = await supabase
      .from("applicant_zvoove_document_exports")
      .select("id, applicant_document_id, sha256_checksum, resolved_resource_type, resolved_resource_id, document_route")
      .in("id", documentExportIds);
    const documentIds = [...new Set((exportRows ?? []).map((row) => row.applicant_document_id as string | null).filter((id): id is string => id !== null))];
    if (documentIds.length === 0) {
      return result;
    }
    const { data: documents } = await supabase.from("applicant_documents").select("id, side").in("id", documentIds);
    const sideByDocumentId = new Map((documents ?? []).map((doc) => [doc.id as string, toDocumentSide(doc.side)]));
    const combinedIds = await loadCombinedExportIds(supabase, (exportRows ?? []) as ExportIdentityRow[]);
    for (const row of exportRows ?? []) {
      result.set(
        row.id as string,
        combinedIds.has(row.id as string) ? "combined" : (sideByDocumentId.get(row.applicant_document_id as string) ?? null),
      );
    }
  } catch {
    // display-only enrichment
  }
  return result;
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

export const ZVOOVE_EXPORT_ATTEMPT_STATUSES = [
  "pending",
  "success",
  "already_current",
  "verification_failed",
  "failed",
  "partial_success",
] as const;

export type ZvooveExportAttemptStatus = (typeof ZVOOVE_EXPORT_ATTEMPT_STATUSES)[number];

/** full: applicant transfer (with whatever documents were eligible). documents_only: a later, separate document transfer. */
export type ZvooveExportAttemptScope = "full" | "documents_only";

export function parseZvooveExportAttemptScope(value: unknown): ZvooveExportAttemptScope {
  // Rows recorded before scope existed are all full attempts.
  return value === "documents_only" ? "documents_only" : "full";
}

export type ZvooveDocumentExportStatus = "pending" | "success" | "failed" | "reconciliation_required";

export type ZvooveDocumentExportEntry = {
  documentExportId: string;
  documentTypeLabel: string;
  route: string;
  status: ZvooveDocumentExportStatus;
  errorCode: string | null;
  errorHttpStatus: number | null;
  createdAt: string;
  /** When this row's outcome was settled (null for rows recorded before it was tracked). */
  resolvedAt?: string | null;
};

export type ZvooveExportAttemptEntry = {
  attemptId: string;
  createdAt: string;
  /** null while the attempt is still pending (or was abandoned before finalize). */
  resolvedAt: string | null;
  status: ZvooveExportAttemptStatus;
  scope: ZvooveExportAttemptScope;
  /** Already the safe, non-secret Personalnummer column — never the raw Zvoove resource id/type or claim token. */
  personalnummer: string;
  errorCode: string | null;
  /** Logical field names only (never values), exactly as recorded on the attempt. */
  attemptedFields: string[];
  /** office_users.full_name of whoever triggered the attempt — null when it no longer resolves, never a raw user id. */
  actorName: string | null;
  documents: ZvooveDocumentExportEntry[];
};

type ExportAttemptRow = {
  id: string;
  created_at: string;
  resolved_at: string | null;
  status: ZvooveExportAttemptStatus;
  scope: string | null;
  personalnummer: string;
  error_code: string | null;
  attempted_fields: string[] | null;
  initiated_by: string | null;
};

// initiated_by is read only to resolve the actor's name server-side; it
// is never copied into any returned entry.
const ATTEMPT_COLUMNS = "id, created_at, resolved_at, status, scope, personalnummer, error_code, attempted_fields, initiated_by";

type DocumentExportRow = {
  id: string;
  export_attempt_id: string;
  applicant_document_id: string | null;
  submission_receipt_id: string | null;
  sha256_checksum: string;
  resolved_resource_type: string;
  resolved_resource_id: string;
  document_route: string;
  status: ZvooveDocumentExportStatus;
  error_code: string | null;
  error_http_status: number | null;
  created_at: string;
  resolved_at: string | null;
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
    .select(ATTEMPT_COLUMNS)
    .eq("applicant_id", applicantId)
    .order("created_at", { ascending: false });

  if (attemptsError) {
    console.error("Failed to load office Zvoove export history", { code: attemptsError.code ?? "UNKNOWN" });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  return buildAttemptEntries(supabase, (attempts ?? []) as ExportAttemptRow[]);
}

/**
 * One Zvoove export attempt, for the global Exportverlauf's inline
 * details row — the same entry shape (and therefore the same
 * ZvooveAttemptDetails presentation) as the per-applicant history above.
 * Reads through office_get_zvoove_export_attempt, which enforces the
 * branch inside the database: a nonexistent attempt and another branch's
 * attempt both come back as zero rows and are deliberately
 * indistinguishable here (same generic error), so an attempt id can
 * never be used to probe another branch.
 */
export async function getOfficeZvooveExportAttemptDetails(
  attemptId: string,
  officeBranch: Branch,
): Promise<ZvooveExportAttemptEntry> {
  const supabase = createAdminClient();

  const { data, error } = await supabase.rpc("office_get_zvoove_export_attempt", {
    p_attempt_id: attemptId,
    p_office_branch: officeBranch,
  });

  if (error) {
    console.error("Failed to load office Zvoove export attempt", { code: error.code ?? "UNKNOWN" });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  const rows = data as { attempt: AttemptDetailsRpcAttempt }[] | null;
  const attempt = rows?.length === 1 ? rows[0].attempt : undefined;
  if (!attempt) {
    console.error("Failed to load office Zvoove export attempt", { code: "NOT_FOUND_OR_BRANCH_MISMATCH" });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }
  if (!ZVOOVE_EXPORT_ATTEMPT_STATUS_SET.has(attempt.status) || !Array.isArray(attempt.documents)) {
    console.error("Failed to load office Zvoove export attempt", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  const sideByDocumentExportId = await loadSidesByDocumentExportId(
    supabase,
    attempt.documents.map((doc) => doc.document_export_id),
  );

  return {
    attemptId: attempt.attempt_id,
    createdAt: attempt.created_at,
    resolvedAt: attempt.resolved_at,
    status: attempt.status as ZvooveExportAttemptStatus,
    scope: parseZvooveExportAttemptScope(attempt.scope),
    personalnummer: attempt.personalnummer,
    errorCode: attempt.error_code,
    attemptedFields: attempt.attempted_fields ?? [],
    actorName: attempt.actor_name,
    documents: attempt.documents.map((doc) => ({
      documentExportId: doc.document_export_id,
      documentTypeLabel: formatDocumentTypeLabel(doc.document_type, sideByDocumentExportId.get(doc.document_export_id) ?? null),
      route: doc.document_route,
      status: doc.status,
      errorCode: doc.error_code,
      errorHttpStatus: doc.error_http_status,
      createdAt: doc.created_at,
      ...(doc.resolved_at !== undefined ? { resolvedAt: doc.resolved_at } : {}),
    })),
  };
}

type AttemptDetailsRpcAttempt = {
  attempt_id: string;
  created_at: string;
  resolved_at: string | null;
  status: string;
  scope?: string | null;
  personalnummer: string;
  error_code: string | null;
  attempted_fields: string[] | null;
  actor_name: string | null;
  documents: {
    document_export_id: string;
    document_type: string | null;
    document_route: string;
    status: ZvooveDocumentExportStatus;
    error_code: string | null;
    error_http_status: number | null;
    created_at: string;
    resolved_at?: string | null;
  }[];
};

const ZVOOVE_EXPORT_ATTEMPT_STATUS_SET = new Set<string>(ZVOOVE_EXPORT_ATTEMPT_STATUSES);

/**
 * Used by the per-applicant history above: attaches each attempt's
 * per-document rows (with German document-type labels) and resolves the
 * actor's name, keeping the input order. Every lookup failure throws the same generic
 * error — never a partially-populated entry.
 */
async function buildAttemptEntries(supabase: SupabaseClient, attemptRows: ExportAttemptRow[]): Promise<ZvooveExportAttemptEntry[]> {
  if (attemptRows.length === 0) {
    return [];
  }

  const attemptIds = attemptRows.map((row) => row.id);

  const { data: documentExports, error: documentExportsError } = await supabase
    .from("applicant_zvoove_document_exports")
    .select(
      "id, export_attempt_id, applicant_document_id, submission_receipt_id, sha256_checksum, resolved_resource_type, resolved_resource_id, document_route, status, error_code, error_http_status, created_at, resolved_at",
    )
    .in("export_attempt_id", attemptIds)
    .order("created_at", { ascending: true });

  if (documentExportsError) {
    console.error("Failed to load office Zvoove export history", { code: documentExportsError.code ?? "UNKNOWN" });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  const documentExportRows = (documentExports ?? []) as DocumentExportRow[];
  const documentIds = [
    ...new Set(documentExportRows.map((row) => row.applicant_document_id).filter((id): id is string => id !== null)),
  ];

  let documentTypeById = new Map<string, string>();
  let documentSideById = new Map<string, DocumentSide | null>();
  if (documentIds.length > 0) {
    const { data: documents, error: documentsError } = await supabase
      .from("applicant_documents")
      .select("id, document_type, side")
      .in("id", documentIds);

    if (documentsError) {
      console.error("Failed to load office Zvoove export history", { code: documentsError.code ?? "UNKNOWN" });
      throw new Error(GENERIC_ERROR_MESSAGE);
    }

    documentTypeById = new Map((documents ?? []).map((doc) => [doc.id as string, doc.document_type as string]));
    documentSideById = new Map((documents ?? []).map((doc) => [doc.id as string, toDocumentSide(doc.side)]));
  }

  const combinedExportIds = await loadCombinedExportIds(supabase, documentExportRows);

  const actorIds = [...new Set(attemptRows.map((row) => row.initiated_by).filter((id): id is string => Boolean(id)))];
  let actorNameById = new Map<string, string>();
  if (actorIds.length > 0) {
    const { data: officeUsers, error: officeUsersError } = await supabase
      .from("office_users")
      .select("id, full_name")
      .in("id", actorIds);

    if (officeUsersError) {
      console.error("Failed to load office Zvoove export history", { code: officeUsersError.code ?? "UNKNOWN" });
      throw new Error(GENERIC_ERROR_MESSAGE);
    }

    actorNameById = new Map((officeUsers ?? []).map((user) => [user.id as string, user.full_name as string]));
  }

  const documentsByAttempt = new Map<string, ZvooveDocumentExportEntry[]>();
  for (const row of documentExportRows) {
    const list = documentsByAttempt.get(row.export_attempt_id) ?? [];
    list.push({
      documentExportId: row.id,
      documentTypeLabel: row.submission_receipt_id
        ? formatDocumentTypeLabel(RECEIPT_HISTORY_TYPE)
        : formatDocumentTypeLabel(
            documentTypeById.get(row.applicant_document_id ?? "") ?? null,
            combinedExportIds.has(row.id) ? "combined" : (documentSideById.get(row.applicant_document_id ?? "") ?? null),
          ),
      route: row.document_route,
      status: row.status,
      errorCode: row.error_code,
      errorHttpStatus: row.error_http_status,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at,
    });
    documentsByAttempt.set(row.export_attempt_id, list);
  }

  return attemptRows.map((row) => ({
    attemptId: row.id,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    status: row.status,
    scope: parseZvooveExportAttemptScope(row.scope),
    personalnummer: row.personalnummer,
    errorCode: row.error_code,
    attemptedFields: row.attempted_fields ?? [],
    actorName: row.initiated_by ? (actorNameById.get(row.initiated_by) ?? null) : null,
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
