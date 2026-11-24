import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { ZvooveErrorCode } from "../errors";
import type { DocumentFailureStage } from "./errors";
import type { ListIssue } from "../failure-fields";
import { toDocumentSide, type DocumentSide } from "@/lib/onboarding/document-sides";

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
  // Where a non-success outcome arose, and the size of the document that
  // was sent — pure diagnostics, never applicant-derived text.
  failureStage?: DocumentFailureStage;
  /**
   * Which paged-list invariant failed (closed vocabulary, ListIssue). Only for a
   * file_listing failure whose cause is the shape of the list, never a message,
   * response value or identifier. The RPC rejects it on a success row.
   */
  failureDetail?: ListIssue;
  fileSizeBytes?: number;
  // Present only for a combined PDF of two permit files: the two source documents
  // behind this one export (applicantDocumentId is the first file). Recorded in
  // the same transaction as the export row.
  sourceDocuments?: CombinedExportSource[];
  // SHA-256 of the combined PDF itself (sha256Checksum is derived from the
  // source hashes, not from these bytes). Audit only.
  combinedContentSha256?: string;
};

export type CombinedExportSource = {
  documentId: string;
  /**
   * Position in the combined PDF, not a physical side: "front" is the first
   * file (the anchor), "back" the second. The database column kept its
   * original vocabulary so earlier rows stay valid; for them the position
   * and the labelled side coincide.
   */
  side: DocumentSide;
  /** SHA-256 of that source file's stored bytes. */
  sha256: string;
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
    p_failure_stage: input.failureStage ?? null,
    p_file_size_bytes: input.fileSizeBytes ?? null,
    // Sent only when there is one: a call without it is identical to the 16-argument call, so it also works against a
    // database that has not received the failure_detail migration yet (PostgREST rejects an argument it does not know).
    ...(input.failureDetail !== undefined ? { p_failure_detail: input.failureDetail } : {}),
    p_source_documents: input.sourceDocuments
      ? input.sourceDocuments.map((source) => ({
          document_id: source.documentId,
          side: source.side,
          sha256: source.sha256,
          combined_content_sha256: input.combinedContentSha256 ?? null,
        }))
      : null,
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
  createdAt: string;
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
    .select("status, created_at, zvoove_kontakt_id, zvoove_contact_id, zvoove_contact_db_id")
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
    createdAt: data.created_at,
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
  /** Front/back side of a permit file; null for every other document and for older unlabeled files. */
  side?: DocumentSide | null;
  /** Upload time, used only to order the two files of a combined PDF. */
  uploadedAt?: string | null;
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
    side?: string | null;
    uploaded_at?: string | null;
  }[];

  return rows.map((row) => ({
    requirementId: row.requirement_id,
    documentType: row.document_type,
    isRequired: row.is_required,
    documentId: row.document_id,
    status: row.status,
    side: toDocumentSide(row.side),
    uploadedAt: row.uploaded_at ?? null,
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

export type ResolveByEvidenceInput = {
  claimToken: string;
  applicantId: string;
  applicantDocumentId: string;
  sha256Checksum: string;
  resolvedResourceType: "candidate" | "employee";
  resolvedResourceId: string;
  documentRoute: string;
  resolvedBy: string;
  note: string;
} & (
  | { outcome: "attested_absent" }
  | { outcome: "adopted_existing"; zvooveContactId: number; zvooveContactDbId: number; zvooveKontaktId?: number }
);

export type ResolveByEvidenceResult =
  | { resolved: true; resolution: "released" | "adopted" }
  | { resolved: false; reason: "too_recent" | "not_awaiting" | "rejected" };

/**
 * Settles one uncertain document export from evidence the application has
 * just read from Zvoove, through zvoove_resolve_document_export_by_evidence.
 * The database re-checks everything that matters (the caller's own export
 * claim, the Office user's branch, the current target, the uncertain row,
 * its minimum age), so a stale or forged call changes nothing. Never
 * throws; a refusal is reported as `resolved: false` with a closed reason.
 */
export async function resolveDocumentExportByEvidence(input: ResolveByEvidenceInput): Promise<ResolveByEvidenceResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("zvoove_resolve_document_export_by_evidence", {
    p_claim_token: input.claimToken,
    p_applicant_id: input.applicantId,
    p_applicant_document_id: input.applicantDocumentId,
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
    console.error("zvoove_resolve_document_export_by_evidence_failed", { code: error.code ?? "UNKNOWN" });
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

/**
 * Whether an earlier attempt for this exact (document version, target,
 * route) may have left a file in Zvoove: it was uncertain, reached the
 * upload or read-back stage, or was released by an Office attestation.
 * A new upload for such a document is preceded by a presence check
 * (see document-export-service.ts) so a retry can never duplicate it.
 * Fails closed: a lookup error counts as "may have".
 */
export async function hasPriorUploadAttempt(key: SettledDocumentExportKey): Promise<boolean> {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("applicant_zvoove_document_exports")
    .select("status, failure_stage, reconciliation_outcome")
    .eq("applicant_document_id", key.applicantDocumentId)
    .eq("sha256_checksum", key.sha256Checksum)
    .eq("resolved_resource_type", key.resolvedResourceType)
    .eq("resolved_resource_id", key.resolvedResourceId)
    .eq("document_route", key.documentRoute)
    .neq("status", "success");

  if (error) {
    console.error("has_prior_upload_attempt_failed", { code: error.code ?? "UNKNOWN" });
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

/**
 * Has this applicant ever been exported to a zvoove target OTHER than the current one? A converted applicant
 * (Bewerber -> Mitarbeiter, or a re-link to another record) keeps no history in zvoove_links, which holds one row
 * for the current target only. What does persist is where each export attempt and each document export was
 * resolved: applicant_zvoove_export_attempts.resolved_resource_type / resolved_zvoove_resource_id and
 * applicant_zvoove_document_exports.resolved_resource_type / resolved_resource_id. Any such row whose (type, id) is
 * not the current target is evidence that earlier exports went to another record, which may have carried its files
 * over to the current one (unverified), so a first upload must be preceded by a content comparison.
 *
 * It does not matter whether the earlier export succeeded, nor which document it concerned: documents that were
 * never exported before are covered too. A row of the same type with no recorded id is treated as another target
 * (fails toward the extra check). Fails closed: a read error, or a result as large as the read limit, answers true.
 */
export async function hasExportEvidenceOnAnotherTarget(input: {
  applicantId: string;
  resolvedResourceType: "candidate" | "employee";
  resolvedResourceId: string;
}): Promise<boolean> {
  const supabase = createAdminClient();
  const isOther = (type: string | null, id: string | number | null): boolean =>
    type !== null && (type !== input.resolvedResourceType || id === null || String(id) !== input.resolvedResourceId);

  const attempts = await supabase
    .from("applicant_zvoove_export_attempts")
    .select("resolved_resource_type, resolved_zvoove_resource_id")
    .eq("applicant_id", input.applicantId)
    .not("resolved_resource_type", "is", null)
    .limit(OTHER_TARGET_READ_LIMIT);
  if (attempts.error) {
    console.error("has_export_evidence_on_another_target_failed", { code: attempts.error.code ?? "UNKNOWN", source: "attempts" });
    return true;
  }

  const exportsResult = await supabase
    .from("applicant_zvoove_document_exports")
    .select("resolved_resource_type, resolved_resource_id, applicant_zvoove_export_attempts!inner(applicant_id)")
    .eq("applicant_zvoove_export_attempts.applicant_id", input.applicantId)
    .limit(OTHER_TARGET_READ_LIMIT);
  if (exportsResult.error) {
    console.error("has_export_evidence_on_another_target_failed", { code: exportsResult.error.code ?? "UNKNOWN", source: "document_exports" });
    return true;
  }

  const attemptRows = (attempts.data ?? []) as { resolved_resource_type: string | null; resolved_zvoove_resource_id: string | null }[];
  const exportRows = (exportsResult.data ?? []) as unknown as { resolved_resource_type: string | null; resolved_resource_id: string | null }[];
  if (attemptRows.length >= OTHER_TARGET_READ_LIMIT || exportRows.length >= OTHER_TARGET_READ_LIMIT) {
    return true; // too many rows to prove anything: fail closed
  }
  return (
    attemptRows.some((row) => isOther(row.resolved_resource_type, row.resolved_zvoove_resource_id)) ||
    exportRows.some((row) => isOther(row.resolved_resource_type, row.resolved_resource_id))
  );
}

const OTHER_TARGET_READ_LIMIT = 1000;
