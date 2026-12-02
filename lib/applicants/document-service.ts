import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { toPublicStorageUrl } from "@/lib/supabase/urls";
import { DOCUMENT_REQUIREMENT_DEFINITIONS, isActiveDocumentType } from "@/lib/onboarding/document-requirements";
import { ALLOWED_DOCUMENT_MIME_TYPES, MAX_DOCUMENT_FILE_SIZE_BYTES } from "@/lib/onboarding/document-limits";
import { toDocumentSide, type DocumentSide } from "@/lib/onboarding/document-sides";
import { inspectUploadContent, MAX_IMAGE_PIXELS, type FileContentRejection } from "@/lib/uploads/file-content";
import { safeDocumentFilename } from "@/lib/uploads/safe-filename";

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

// Storage bucket and limits. These values must match the ones enforced
// inside prepare_document_upload
// (supabase/migrations/20260803131152_documents_foundation.sql) — the
// database is the primary authority at prepare time (request-supplied
// values), this module independently re-validates the actual bytes that
// landed in Storage after upload, so it needs its own copies of the same
// limits to compare against.
const DOCUMENT_BUCKET = "applicant-documents";
const MAX_FILE_SIZE_BYTES = MAX_DOCUMENT_FILE_SIZE_BYTES;
const ALLOWED_MIME_TYPES = new Set<string>(ALLOWED_DOCUMENT_MIME_TYPES);
const DOWNLOAD_URL_EXPIRY_SECONDS = 300;

// Canonical requirement order, taken from DOCUMENT_REQUIREMENT_DEFINITIONS
// (lib/onboarding/document-requirements.ts) rather than database insertion
// order — the seeding RPC upserts rows in whatever order Postgres happens
// to process the VALUES list, which is not a display order guarantee.
// Any document_type not present in the canonical catalog (should not
// happen) sorts after every known type, in stable relative order.
const CANONICAL_DOCUMENT_TYPE_ORDER = new Map(
  DOCUMENT_REQUIREMENT_DEFINITIONS.map((definition, index) => [definition.documentType, index]),
);

function canonicalOrderIndex(documentType: string): number {
  return CANONICAL_DOCUMENT_TYPE_ORDER.get(documentType) ?? Number.MAX_SAFE_INTEGER;
}

export type DocumentRequirementRecord = {
  id: string;
  documentType: string;
  isRequired: boolean;
  reason: string | null;
  dueAt: string | null;
  satisfiedAt: string | null;
  maxFiles: number;
  /**
   * True only for a submitted applicant, and only for a requirement
   * Office explicitly requested via "Nachreichung anfordern" that does
   * not yet have a verified document — see
   * applicant_open_document_request_requirement_ids and the four
   * document-mutation RPCs' own scoped guard
   * (supabase/migrations/20260826090000_document_reminder_workflow.sql).
   * Always false for an in_progress applicant, who already has full
   * upload access through the ordinary path this flag has nothing to
   * do with. This is a display hint only — the database RPCs remain
   * the sole authoritative enforcement regardless of what this says.
   */
  openForPostSubmissionReupload: boolean;
};

export type ApplicantDocumentStatus =
  | "pending_upload"
  | "uploaded"
  | "verified"
  | "rejected"
  | "superseded";

export type ApplicantDocumentRecord = {
  id: string;
  requirementId: string | null;
  documentType: string;
  storagePath: string;
  originalFilename: string;
  mimeType: string;
  fileSize: number;
  status: ApplicantDocumentStatus;
  uploadedAt: string;
  verifiedAt: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  /** Front/back of a permit document; null for other types and for files uploaded without a side. */
  side?: DocumentSide | null;
};

export type DocumentCompletion = {
  requiredCount: number;
  completedRequiredCount: number;
  isComplete: boolean;
};

export type ApplicantDocumentsDraft = {
  requirements: DocumentRequirementRecord[];
  documents: ApplicantDocumentRecord[];
  completion: DocumentCompletion;
};

/**
 * Loads the applicant's currently applicable document requirements, their
 * uploaded document metadata, and completion reporting, in one normalized
 * camelCase object.
 *
 * Re-seeds on every call via seed_applicant_document_requirements — this
 * is expected and safe: the RPC is idempotent (ON CONFLICT DO UPDATE
 * keyed on (applicant_id, document_type)), so repeated calls never create
 * duplicates or change requirement ids, and it recalculates applicability
 * from the applicant's current profile values. Its returned rows are the
 * authoritative "currently applicable" set — a requirement that was
 * applicable in the past but no longer is remains stored in the database
 * for audit history, but is deliberately excluded here so this loader
 * never renders a stale conditional requirement.
 *
 * Requirement order follows DOCUMENT_REQUIREMENT_DEFINITIONS' canonical
 * order, not database insertion order. Document order is grouped by that
 * same canonical requirement order, then by uploaded_at ascending within
 * a requirement (oldest version first) — a stable, deterministic order
 * that doesn't depend on primary key generation order.
 */
export async function loadApplicantDocumentsDraft(
  applicantId: string,
): Promise<ApplicantDocumentsDraft | null> {
  const supabase = createAdminClient();

  const { data: seeded, error: seedError } = await supabase.rpc(
    "seed_applicant_document_requirements",
    { p_applicant_id: applicantId },
  );

  if (seedError) {
    console.error("Failed to seed applicant document requirements", {
      code: seedError.code ?? "UNKNOWN",
    });
    return null;
  }

  const applicableRequirementIds = (seeded ?? []).map(
    (row: { requirement_id: string }) => row.requirement_id,
  );

  const completionPromise = supabase.rpc("get_document_completion", {
    p_applicant_id: applicantId,
  });

  // Fetched unconditionally (not gated on applicant status here) — for
  // an in_progress applicant this set is normally empty and irrelevant
  // anyway (they already have full upload access through the ordinary
  // in_progress path), so there is no meaningful cost to always asking
  // rather than adding a second status lookup just to skip it.
  const openRequestRequirementIdsPromise = supabase.rpc(
    "applicant_open_document_request_requirement_ids",
    { p_applicant_id: applicantId },
  );

  let requirementRows: {
    id: string;
    document_type: string;
    is_required: boolean;
    reason: string | null;
    due_at: string | null;
    satisfied_at: string | null;
    max_files: number;
  }[] = [];

  if (applicableRequirementIds.length > 0) {
    const { data, error } = await supabase
      .from("applicant_document_requirements")
      .select("id, document_type, is_required, reason, due_at, satisfied_at, max_files")
      .eq("applicant_id", applicantId)
      .in("id", applicableRequirementIds);

    if (error) {
      console.error("Failed to load applicant document requirements", {
        code: error.code ?? "UNKNOWN",
      });
      return null;
    }

    requirementRows = data ?? [];
  }

  const [completionResult, openRequestRequirementIdsResult] = await Promise.all([
    completionPromise,
    openRequestRequirementIdsPromise,
  ]);

  if (completionResult.error) {
    console.error("Failed to load applicant document completion", {
      code: completionResult.error.code ?? "UNKNOWN",
    });
    return null;
  }

  if (openRequestRequirementIdsResult.error) {
    console.error("Failed to load open document request requirement ids", {
      code: openRequestRequirementIdsResult.error.code ?? "UNKNOWN",
    });
    return null;
  }

  const openRequestRequirementIds = new Set(
    (openRequestRequirementIdsResult.data ?? []).map(
      (row: { requirement_id: string }) => row.requirement_id,
    ),
  );

  const completionRow = completionResult.data?.[0];
  if (!completionRow) {
    console.error("Failed to load applicant document completion", {
      code: "UNKNOWN",
    });
    return null;
  }

  const requirements: DocumentRequirementRecord[] = requirementRows
    .map((row) => ({
      id: row.id,
      documentType: row.document_type,
      isRequired: row.is_required,
      reason: row.reason,
      dueAt: row.due_at,
      satisfiedAt: row.satisfied_at,
      maxFiles: Number(row.max_files),
      openForPostSubmissionReupload: openRequestRequirementIds.has(row.id),
    }))
    .sort((a, b) => canonicalOrderIndex(a.documentType) - canonicalOrderIndex(b.documentType));

  const requirementOrderIndex = new Map(requirements.map((r) => [r.id, canonicalOrderIndex(r.documentType)]));

  let documents: ApplicantDocumentRecord[] = [];
  if (requirements.length > 0) {
    const { data: documentRows, error: documentsError } = await supabase
      .from("applicant_documents")
      .select(
        "id, requirement_id, document_type, storage_path, original_filename, mime_type, file_size, status, uploaded_at, verified_at, rejected_at, rejection_reason, side",
      )
      .eq("applicant_id", applicantId)
      .in("requirement_id", requirements.map((r) => r.id))
      .order("uploaded_at", { ascending: true });

    if (documentsError) {
      console.error("Failed to load applicant documents", {
        code: documentsError.code ?? "UNKNOWN",
      });
      return null;
    }

    // A version Lohn rejected after Office verified (and exported) it keeps
    // status 'verified' in the database for the history. For the
    // applicant it is simply a rejected document that must be replaced, so
    // it is presented as such — the same state the replace flow, the
    // missing-document computation and the reminders already handle.
    const { data: lohnRejectionRows, error: lohnRejectionsError } = await supabase
      .from("lohn_document_checks")
      .select("applicant_document_id, rejection_reason, checked_at")
      .eq("applicant_id", applicantId)
      .eq("decision", "rejected");

    if (lohnRejectionsError) {
      console.error("Failed to load applicant document rejections", {
        code: lohnRejectionsError.code ?? "UNKNOWN",
      });
      return null;
    }

    const lohnRejections = new Map(
      (lohnRejectionRows ?? []).map((row) => [row.applicant_document_id as string, row]),
    );

    documents = (documentRows ?? [])
      .map((row) => {
        const lohnRejection = row.status === "verified" ? lohnRejections.get(row.id) : undefined;
        return lohnRejection
          ? { ...row, status: "rejected", rejected_at: lohnRejection.checked_at, rejection_reason: lohnRejection.rejection_reason }
          : row;
      })
      .map((row) => ({
        id: row.id,
        requirementId: row.requirement_id,
        documentType: row.document_type,
        storagePath: row.storage_path,
        originalFilename: row.original_filename,
        mimeType: row.mime_type,
        fileSize: Number(row.file_size),
        status: row.status as ApplicantDocumentStatus,
        uploadedAt: row.uploaded_at,
        verifiedAt: row.verified_at,
        rejectedAt: row.rejected_at,
        rejectionReason: row.rejection_reason,
        side: toDocumentSide(row.side),
      }))
      .sort((a, b) => {
        const aIndex = a.requirementId ? requirementOrderIndex.get(a.requirementId) ?? Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
        const bIndex = b.requirementId ? requirementOrderIndex.get(b.requirementId) ?? Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
        return aIndex - bIndex;
      });
  }

  return {
    requirements,
    documents,
    completion: {
      requiredCount: Number(completionRow.required_count),
      completedRequiredCount: Number(completionRow.completed_required_count),
      isComplete: completionRow.is_complete,
    },
  };
}

export type SimpleDocumentMutationResult =
  | { success: true }
  | { success: false; error: string };

export type PrepareDocumentUploadInput = {
  requirementId: string;
  originalFilename: string;
  mimeType: string;
  fileSize: number;
  replacedDocumentId?: string | null;
  /** Front/back of a permit document (see lib/onboarding/document-sides.ts). */
  side?: DocumentSide | null;
};

export type PrepareDocumentUploadResult =
  | {
      success: true;
      documentId: string;
      storagePath: string;
    }
  | {
      success: false;
      error: string;
    };

/**
 * Prepares a new document upload via prepare_document_upload. Never
 * generates a document id or storage path itself — both come from the
 * database, which is the sole authority for that server-side path
 * construction. Does not mint a signed URL; that belongs to a later
 * ticket.
 */
export async function prepareDocumentUpload(
  applicantId: string,
  input: PrepareDocumentUploadInput,
): Promise<PrepareDocumentUploadResult> {
  const supabase = createAdminClient();

  const { data, error } = await supabase.rpc("prepare_document_upload", {
    p_applicant_id: applicantId,
    p_requirement_id: input.requirementId,
    // The stored name is shown to staff and reused in exports: never the raw
    // browser value.
    p_original_filename: safeDocumentFilename(input.originalFilename, input.mimeType),
    p_mime_type: input.mimeType,
    p_file_size: input.fileSize,
    p_replaced_document_id: input.replacedDocumentId ?? null,
    p_side: input.side ?? null,
  });

  if (error) {
    console.error("Failed to prepare document upload", {
      code: error.code ?? "UNKNOWN",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const row = data?.[0];
  if (!row) {
    console.error("Failed to prepare document upload", { code: "UNKNOWN" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return {
    success: true,
    documentId: row.document_id,
    storagePath: row.storage_path,
  };
}

/** Confirms a pending_upload document as uploaded via confirm_document_upload. */
export async function confirmDocumentUpload(
  applicantId: string,
  documentId: string,
): Promise<SimpleDocumentMutationResult> {
  const supabase = createAdminClient();

  const { error } = await supabase.rpc("confirm_document_upload", {
    p_applicant_id: applicantId,
    p_document_id: documentId,
  });

  if (error) {
    console.error("Failed to confirm document upload", {
      code: error.code ?? "UNKNOWN",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true };
}

/** Marks a document as superseded via supersede_document. */
export async function supersedeDocument(
  applicantId: string,
  documentId: string,
): Promise<SimpleDocumentMutationResult> {
  const supabase = createAdminClient();

  const { error } = await supabase.rpc("supersede_document", {
    p_applicant_id: applicantId,
    p_document_id: documentId,
  });

  if (error) {
    console.error("Failed to supersede document", {
      code: error.code ?? "UNKNOWN",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true };
}

/**
 * Labels an existing, unlabeled permit file as Vorderseite/Rückseite via
 * set_document_side. A label only — the file, its status and its review
 * are untouched; refused once Office verified the file or when that side
 * is already taken.
 */
export async function setDocumentSide(
  applicantId: string,
  documentId: string,
  side: DocumentSide,
): Promise<SimpleDocumentMutationResult> {
  const supabase = createAdminClient();

  const { error } = await supabase.rpc("set_document_side", {
    p_applicant_id: applicantId,
    p_document_id: documentId,
    p_side: side,
  });

  if (error) {
    console.error("Failed to set document side", { code: error.code ?? "UNKNOWN" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true };
}

/**
 * Atomically confirms a replacement via confirm_document_replacement:
 * marks the new document uploaded and the replaced document superseded
 * in one database transaction.
 */
export async function confirmDocumentReplacement(
  applicantId: string,
  newDocumentId: string,
  replacedDocumentId: string,
): Promise<SimpleDocumentMutationResult> {
  const supabase = createAdminClient();

  const { error } = await supabase.rpc("confirm_document_replacement", {
    p_applicant_id: applicantId,
    p_new_document_id: newDocumentId,
    p_replaced_document_id: replacedDocumentId,
  });

  if (error) {
    console.error("Failed to confirm document replacement", {
      code: error.code ?? "UNKNOWN",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true };
}

/**
 * Completes the Documents step via complete_documents_step. This RPC is
 * intentionally non-blocking (Ticket 5.8.2 correction): missing required
 * documents never prevent this from succeeding or from advancing
 * current_step.
 */
export async function completeDocumentsStep(
  applicantId: string,
): Promise<SimpleDocumentMutationResult> {
  const supabase = createAdminClient();

  const { error } = await supabase.rpc("complete_documents_step", {
    p_applicant_id: applicantId,
  });

  if (error) {
    console.error("Failed to complete documents step", {
      code: error.code ?? "UNKNOWN",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true };
}

export type NachreichungState = {
  /** The applicant clicked "Fertig" after the newest Nachreichung activity. */
  finished: boolean;
};

/**
 * Whether the applicant may/has finished the current Nachreichung visit
 * (get_applicant_nachreichung_state). Null on an infrastructure failure —
 * the page then simply offers no Fertig button rather than guessing.
 */
export async function loadNachreichungState(applicantId: string): Promise<NachreichungState | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("get_applicant_nachreichung_state", {
    p_applicant_id: applicantId,
  });

  if (error) {
    console.error("Failed to load Nachreichung state", { code: error.code ?? "UNKNOWN" });
    return null;
  }

  const row = (data as { finished: boolean }[] | null)?.[0];
  return row ? { finished: row.finished } : null;
}

/**
 * Records the explicit "Fertig" of a Nachreichung visit
 * (complete_applicant_nachreichung). Idempotent. Only a state marker:
 * it never verifies, exports, emails, or closes any document request.
 */
export async function completeNachreichung(applicantId: string): Promise<SimpleDocumentMutationResult> {
  const supabase = createAdminClient();
  const { error } = await supabase.rpc("complete_applicant_nachreichung", {
    p_applicant_id: applicantId,
  });

  if (error) {
    console.error("Failed to complete Nachreichung", { code: error.code ?? "UNKNOWN" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true };
}

function storageErrorCode(error: { statusCode?: string; name?: string } | null): string {
  return error?.statusCode ?? error?.name ?? "UNKNOWN";
}

type OwnedDocumentRow = {
  id: string;
  applicantId: string;
  requirementId: string | null;
  storagePath: string;
  mimeType: string;
  fileSize: number;
  status: ApplicantDocumentStatus;
};

/**
 * Loads exactly the document metadata needed for authorization checks.
 * Filters by both id and applicant_id in the same query — a document
 * that exists but belongs to another applicant is indistinguishable from
 * one that doesn't exist at all, matching the ownership-oracle avoidance
 * used throughout the database RPCs. Not exported; every caller in this
 * file that needs a document row for authorization goes through this.
 */
async function loadOwnedDocumentRow(
  applicantId: string,
  documentId: string,
): Promise<OwnedDocumentRow | null> {
  const supabase = createAdminClient();

  const { data, error } = await supabase
    .from("applicant_documents")
    .select("id, applicant_id, requirement_id, document_type, storage_path, mime_type, file_size, status")
    .eq("id", documentId)
    .eq("applicant_id", applicantId)
    .maybeSingle();

  if (error) {
    console.error("Failed to load owned document row", {
      code: error.code ?? "UNKNOWN",
    });
    return null;
  }

  // A retired document type (Ticket P1) is treated exactly like a
  // nonexistent document: never confirmed, replaced, or opened again,
  // whatever stale document id a browser still holds.
  if (!data || !isActiveDocumentType(data.document_type)) {
    return null;
  }

  return {
    id: data.id,
    applicantId: data.applicant_id,
    requirementId: data.requirement_id,
    storagePath: data.storage_path,
    mimeType: data.mime_type,
    fileSize: Number(data.file_size),
    status: data.status as ApplicantDocumentStatus,
  };
}

const UPLOAD_NOT_RECEIVED_MESSAGE =
  "Die Datei ist nicht vollständig bei uns angekommen. Bitte laden Sie sie erneut hoch.";
const UPLOAD_MISMATCH_MESSAGE =
  "Die hochgeladene Datei stimmt nicht mit der ausgewählten Datei überein. Bitte laden Sie sie erneut hoch.";

const CONTENT_REJECTION_MESSAGES: Record<FileContentRejection, string> = {
  type_mismatch:
    "Der Inhalt der Datei passt nicht zum Dateityp. Erlaubt sind echte PDF-, JPG- oder PNG-Dateien. Eine umbenannte Datei reicht nicht; bitte speichern oder fotografieren Sie das Dokument neu.",
  damaged:
    "Die Datei ist beschädigt oder unvollständig. Bitte speichern oder fotografieren Sie das Dokument neu und laden Sie es erneut hoch.",
  image_too_large: `Das Bild hat zu viele Bildpunkte (höchstens ${MAX_IMAGE_PIXELS / 1_000_000} Megapixel). Bitte verkleinern Sie es und laden Sie es erneut hoch.`,
};

/**
 * Verifies the Storage object behind a pending_upload row exists, matches the
 * size / content type recorded at prepare time, and that its bytes really are
 * a file of that type within the image limits (lib/uploads/file-content.ts).
 * Returns an accurate applicant-facing error (object missing vs. metadata
 * mismatch vs. content) instead of the generic message, and logs the reason
 * for operators.
 */
async function verifyStoredObject(
  row: OwnedDocumentRow,
  logLabel: string,
): Promise<SimpleDocumentMutationResult> {
  const supabase = createAdminClient();
  const { data: info, error: infoError } = await supabase.storage
    .from(DOCUMENT_BUCKET)
    .info(row.storagePath);

  if (infoError || !info) {
    // .info() errors (including "Object not found") are treated
    // identically here: the object cannot be confirmed as uploaded.
    console.error(`Failed to verify stored ${logLabel}`, {
      code: storageErrorCode(infoError),
    });
    return { success: false, error: UPLOAD_NOT_RECEIVED_MESSAGE };
  }

  const sizeValid =
    typeof info.size === "number" &&
    info.size > 0 &&
    info.size <= MAX_FILE_SIZE_BYTES &&
    info.size === row.fileSize;

  // Content-type checks only apply when Storage actually reports one —
  // matches the ticket's explicit "when Storage reports a content type"
  // qualifier. Size is expected to always be reported and is required.
  const contentTypeValid =
    !info.contentType ||
    (ALLOWED_MIME_TYPES.has(info.contentType) && info.contentType === row.mimeType);

  if (!sizeValid || !contentTypeValid) {
    console.error(`Stored ${logLabel} metadata mismatch`, {
      code: "METADATA_MISMATCH",
      sizeValid,
      contentTypeValid,
    });
    return { success: false, error: UPLOAD_MISMATCH_MESSAGE };
  }

  // Everything above is what the uploader declared to Storage. The size was
  // just bounded, so reading the object here is bounded too.
  const { data: blob, error: downloadError } = await supabase.storage
    .from(DOCUMENT_BUCKET)
    .download(row.storagePath);

  if (downloadError || !blob) {
    console.error(`Failed to read stored ${logLabel}`, {
      code: storageErrorCode(downloadError),
    });
    return { success: false, error: UPLOAD_NOT_RECEIVED_MESSAGE };
  }

  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes.length !== row.fileSize) {
    console.error(`Stored ${logLabel} metadata mismatch`, { code: "METADATA_MISMATCH", sizeValid: false });
    return { success: false, error: UPLOAD_MISMATCH_MESSAGE };
  }

  const content = inspectUploadContent(bytes, row.mimeType);
  if (!content.ok) {
    // The reason only: never the name or any content.
    console.error(`Stored ${logLabel} content rejected`, { code: "CONTENT_REJECTED", reason: content.reason });
    return { success: false, error: CONTENT_REJECTION_MESSAGES[content.reason] };
  }

  return { success: true };
}

export type CreateDocumentUploadAuthorizationResult =
  | {
      success: true;
      documentId: string;
      /**
       * The complete signed-upload URL on the public Storage origin. Built
       * here, at runtime, so the browser never has to know the Supabase
       * origin itself: a NEXT_PUBLIC_* read in client code is frozen at
       * `next build` time, and a build without that variable left every
       * browser upload with no URL to PUT to.
       */
      uploadUrl: string;
    }
  | {
      success: false;
      error: string;
    };

/**
 * Prepares a document row via prepareDocumentUpload, then mints a
 * short-lived Storage upload authorization for its server-generated
 * path. The caller (a Server Action) only ever receives the signed
 * upload URL (exact path + single-use token) and the document id —
 * never the service-role key, never arbitrary bucket access. The browser
 * PUTs the file (multipart, `x-upsert: false`) to that URL as is.
 */
export async function createDocumentUploadAuthorization(
  applicantId: string,
  input: PrepareDocumentUploadInput,
): Promise<CreateDocumentUploadAuthorizationResult> {
  await releaseStalePendingUploads(applicantId, input.requirementId);

  const prepared = await prepareDocumentUpload(applicantId, input);

  if (!prepared.success) {
    return { success: false, error: prepared.error };
  }

  const supabase = createAdminClient();
  const { data, error } = await supabase.storage
    .from(DOCUMENT_BUCKET)
    .createSignedUploadUrl(prepared.storagePath);

  if (error || !data) {
    console.error("Failed to create signed upload URL", {
      code: storageErrorCode(error),
    });

    // Best-effort cleanup: the pending_upload row now has no valid
    // upload authorization and can never be completed. Superseding it
    // (rather than deleting it directly) removes it from the active-file
    // count so a fresh prepare attempt isn't blocked by max_files. If
    // this cleanup call itself fails, the row is simply left
    // pending_upload — it is never deleted directly from here.
    await supersedeDocument(applicantId, prepared.documentId);

    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return {
    success: true,
    documentId: prepared.documentId,
    uploadUrl: toPublicStorageUrl(data.signedUrl),
  };
}

// A prepared upload that was never confirmed within this window is an
// orphan (closed tab, lost connection, failed Storage PUT), not an upload
// in flight. A 10 MB upload would need under 45 kbit/s to exceed it. Even
// then nothing is lost or falsely confirmed: confirmation requires
// pending_upload, so that upload fails and the applicant retries.
const STALE_PENDING_UPLOAD_MS = 30 * 60 * 1000;

/**
 * prepare_document_upload counts a pending_upload row as an occupied file
 * slot. An upload that failed after prepare therefore leaves an orphan
 * that blocks every retry (a requirement with max_files = 1, like the
 * Infektionsschutzbelehrung, can then never be uploaded again). Before a
 * new prepare, orphans of this requirement older than
 * STALE_PENDING_UPLOAD_MS are superseded. Only pending_upload rows are
 * touched, only by status change: nothing is confirmed, nothing in
 * Storage is deleted or overwritten, and uploaded/verified documents are
 * never read or changed here. Best-effort — a failure here only means the
 * prepare below reports its own error.
 */
async function releaseStalePendingUploads(applicantId: string, requirementId: string): Promise<void> {
  const supabase = createAdminClient();
  const cutoff = new Date(Date.now() - STALE_PENDING_UPLOAD_MS).toISOString();

  const { data, error } = await supabase
    .from("applicant_documents")
    .select("id")
    .eq("applicant_id", applicantId)
    .eq("requirement_id", requirementId)
    .eq("status", "pending_upload")
    .lt("uploaded_at", cutoff);

  if (error) {
    console.error("Failed to look up stale pending uploads", { code: error.code ?? "UNKNOWN" });
    return;
  }

  for (const row of data ?? []) {
    await supersedeDocument(applicantId, row.id);
  }
}

/**
 * Releases the file slot of an upload the browser just saw fail (Storage
 * PUT or confirmation). Acts only while the row is still pending_upload:
 * if the confirmation actually went through (lost response), the document
 * is 'uploaded' and is left exactly as it is. Never deletes a Storage
 * object.
 */
export async function abandonPendingDocumentUpload(
  applicantId: string,
  documentId: string,
): Promise<SimpleDocumentMutationResult> {
  const row = await loadOwnedDocumentRow(applicantId, documentId);

  if (!row || row.status !== "pending_upload") {
    return { success: true };
  }

  return supersedeDocument(applicantId, documentId);
}

/**
 * Confirms an uploaded document only after verifying the Storage object
 * itself exists and its reported metadata is consistent with the
 * database row created during prepare. Never trusts metadata the browser
 * might resend at confirmation time — the database row from prepare is
 * the sole authoritative expectation.
 */
export async function confirmStoredDocumentUpload(
  applicantId: string,
  documentId: string,
): Promise<SimpleDocumentMutationResult> {
  const row = await loadOwnedDocumentRow(applicantId, documentId);

  if (!row) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  // Idempotent: a repeated confirmation (retry after a lost response)
  // of an already confirmed upload is a success, never an error.
  if (row.status === "uploaded") {
    return { success: true };
  }

  if (row.status !== "pending_upload") {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const verified = await verifyStoredObject(row, "document upload");
  if (!verified.success) {
    return verified;
  }

  return confirmDocumentUpload(applicantId, documentId);
}

/**
 * Confirms a document replacement only after verifying the new Storage
 * object exists and matches the prepared database row. The old document
 * is never superseded until confirmDocumentReplacement itself runs
 * (which only happens after this verification succeeds) — a failed
 * verification leaves both the old row and the new pending row
 * unchanged.
 */
export async function confirmStoredDocumentReplacement(
  applicantId: string,
  newDocumentId: string,
  replacedDocumentId: string,
): Promise<SimpleDocumentMutationResult> {
  const newRow = await loadOwnedDocumentRow(applicantId, newDocumentId);

  if (!newRow || newRow.status !== "pending_upload") {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const verified = await verifyStoredObject(newRow, "document replacement");
  if (!verified.success) {
    return verified;
  }

  return confirmDocumentReplacement(applicantId, newDocumentId, replacedDocumentId);
}

const DOWNLOADABLE_STATUSES = new Set<ApplicantDocumentStatus>([
  "uploaded",
  "verified",
  "rejected",
]);

export type CreateDocumentDownloadUrlResult =
  | {
      success: true;
      signedUrl: string;
    }
  | {
      success: false;
      error: string;
    };

/**
 * Creates a short-lived signed download URL for the applicant's own
 * document. pending_upload is excluded because it was never confirmed;
 * superseded is excluded because it's historical and shouldn't be
 * exposed through ordinary applicant-facing download. rejected remains
 * downloadable so the applicant can inspect what was rejected.
 *
 * Existence and ownership are checked together (loadOwnedDocumentRow) —
 * a missing document and a wrong-owner document are indistinguishable
 * to the caller. Never returns storagePath.
 */
export async function createDocumentDownloadUrl(
  applicantId: string,
  documentId: string,
): Promise<CreateDocumentDownloadUrlResult> {
  const row = await loadOwnedDocumentRow(applicantId, documentId);

  if (!row || !DOWNLOADABLE_STATUSES.has(row.status)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const supabase = createAdminClient();
  const { data, error } = await supabase.storage
    .from(DOCUMENT_BUCKET)
    .createSignedUrl(row.storagePath, DOWNLOAD_URL_EXPIRY_SECONDS, { download: true });

  if (error || !data) {
    console.error("Failed to create document download URL", {
      code: storageErrorCode(error),
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true, signedUrl: toPublicStorageUrl(data.signedUrl) };
}
