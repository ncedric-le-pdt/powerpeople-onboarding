import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { toPublicStorageUrl } from "@/lib/supabase/urls";
import type { Branch } from "@/lib/data/branches";
import { isActiveDocumentType } from "@/lib/onboarding/document-requirements";
import { isSidedDocumentType, toDocumentSide, type DocumentSide } from "@/lib/onboarding/document-sides";
import { sendDocumentRejectionNotification } from "@/lib/applicants/reminder-service";

const GENERIC_ERROR_MESSAGE = "Die Aktion konnte nicht durchgeführt werden. Bitte versuchen Sie es erneut.";
const STALE_STATE_ERROR_MESSAGE =
  "Dieses Dokument befindet sich nicht mehr in einem prüfbaren Zustand. Bitte laden Sie die Seite neu.";
const INVALID_REASON_ERROR_MESSAGE = "Bitte geben Sie einen gültigen Ablehnungsgrund an.";

const DOCUMENT_BUCKET = "applicant-documents";
const DOWNLOAD_URL_EXPIRY_SECONDS = 300;
const MAX_REJECTION_REASON_LENGTH = 1000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The document state a successful verify/reject has committed — exactly
 * what office_verify_applicant_document / office_reject_applicant_document
 * write (status, and for a rejection the trimmed reason), known without a
 * second read. The Office UI renders it immediately from the action result
 * instead of depending on a router refresh to show it.
 */
export type OfficeReviewedDocumentState =
  | { status: "verified"; rejectionReason: null }
  | { status: "rejected"; rejectionReason: string };

export type OfficeDocumentMutationResult =
  | { success: true; document: OfficeReviewedDocumentState }
  | { success: false; error: string };

/**
 * Maps a Postgrest/RPC error to a fixed, generic, German client-facing
 * message — never the raw error.message or error.code. P0003 (state
 * conflict — see office_verify_applicant_document/
 * office_reject_applicant_document's own "reviewable state" rule) gets
 * its own message because "reload the page" is genuinely actionable
 * feedback, not a backend detail; everything else collapses to one
 * generic message.
 */
function mapMutationError(code: string | undefined): string {
  if (code === "P0003") {
    return STALE_STATE_ERROR_MESSAGE;
  }
  return GENERIC_ERROR_MESSAGE;
}

function isValidUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/**
 * Marks a currently-uploaded document as verified. officeUserId must
 * already be the server-verified caller's id (from
 * lib/office/session.ts's verifyOfficeSession()) — this function trusts
 * its caller on that exactly like every applicant-facing save function
 * trusts a server-verified applicantId.
 */
export async function verifyOfficeDocument(
  applicantId: string,
  documentId: string,
  officeUserId: string,
  officeBranch: Branch,
): Promise<OfficeDocumentMutationResult> {
  if (!isValidUuid(applicantId) || !isValidUuid(documentId)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const supabase = createAdminClient();
  const { error } = await supabase.rpc("office_verify_applicant_document", {
    p_applicant_id: applicantId,
    p_document_id: documentId,
    p_office_user_id: officeUserId,
    p_office_branch: officeBranch,
  });

  if (error) {
    console.error("Failed to verify office document", { code: error.code ?? "UNKNOWN" });
    return { success: false, error: mapMutationError(error.code) };
  }

  return { success: true, document: { status: "verified", rejectionReason: null } };
}

/**
 * What happened to the applicant email that follows a rejection.
 * 'sent'           — email accepted by the provider;
 * 'failed'         — the rejection stands and access is open, but the email
 *                    could not be sent; Office can retry it;
 * 'already_handled' — a replay: the first request already sent it or is
 *                    still sending it, so nothing was sent again;
 * 'not_applicable' — the applicant can no longer act on a request
 *                    (completed/archived) or has no email.
 */
export type RejectionNotificationStatus = "sent" | "failed" | "already_handled" | "not_applicable";

export type OfficeRejectDocumentResult =
  | { success: true; document: OfficeReviewedDocumentState; notification: RejectionNotificationStatus }
  | { success: false; error: string };

export type RejectRpcRow = {
  reminder_id: string | null;
  recipient_email: string | null;
  document_type: string;
  rejection_reason: string;
  should_notify: boolean;
};

export async function deliverRejectionNotification(
  applicantId: string,
  row: RejectRpcRow,
): Promise<RejectionNotificationStatus> {
  if (!row.reminder_id || !row.recipient_email) {
    return "not_applicable";
  }
  if (!row.should_notify) {
    return "already_handled";
  }
  return sendDocumentRejectionNotification({
    reminderId: row.reminder_id,
    applicantId,
    recipientEmail: row.recipient_email,
    documentType: row.document_type,
    rejectionReason: row.rejection_reason,
  });
}

/**
 * Rejects a currently-uploaded document with a required reason, opens
 * Nachreichung for exactly that document type and emails the applicant
 * a secure replacement link.
 *
 * Transaction boundary: office_reject_document_and_request_replacement
 * commits the rejection AND the reminder row that opens upload access
 * (status 'claimed') in one transaction — they can never diverge. The
 * email is sent afterwards, outside the transaction; a send failure
 * leaves the row 'failed' (auditable, retryable via
 * retryRejectionNotification) and never undoes the rejection. The same
 * RPC is idempotent per document version (unique rejected_document_id),
 * so a double click or retried action cannot create a second row or a
 * second email.
 *
 * Reason validation (non-empty after trim, length-capped) is performed
 * here as user-facing feedback *before* the RPC call — the RPC itself
 * re-validates the same rule server-side regardless, so this is
 * defense-in-depth, not the sole guard.
 */
export async function rejectOfficeDocument(
  applicantId: string,
  documentId: string,
  officeUserId: string,
  rejectionReason: string,
  officeBranch: Branch,
): Promise<OfficeRejectDocumentResult> {
  if (!isValidUuid(applicantId) || !isValidUuid(documentId)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const trimmedReason = rejectionReason.trim();
  if (trimmedReason === "" || trimmedReason.length > MAX_REJECTION_REASON_LENGTH) {
    return { success: false, error: INVALID_REASON_ERROR_MESSAGE };
  }

  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_reject_document_and_request_replacement", {
    p_applicant_id: applicantId,
    p_document_id: documentId,
    p_office_user_id: officeUserId,
    p_rejection_reason: trimmedReason,
    p_office_branch: officeBranch,
  });

  if (error) {
    console.error("Failed to reject office document", { code: error.code ?? "UNKNOWN" });
    if (error.code === "P0004") {
      return { success: false, error: INVALID_REASON_ERROR_MESSAGE };
    }
    return { success: false, error: mapMutationError(error.code) };
  }

  const row = ((data ?? []) as RejectRpcRow[])[0];
  if (!row) {
    console.error("Failed to reject office document", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const notification = await deliverRejectionNotification(applicantId, row);

  // The stored reason is btrim(p_rejection_reason); on a replay it is the
  // originally stored one, which is what the row must show.
  return {
    success: true,
    document: { status: "rejected", rejectionReason: row.rejection_reason },
    notification,
  };
}

export type OfficeRetryRejectionNotificationResult =
  | { success: true; notification: RejectionNotificationStatus }
  | { success: false; error: string };

/**
 * Explicit Office retry of a rejection email that failed (or whose
 * attempt went stale). The database re-claims the notification row only
 * when it is actually unsent, so pressing this for an already-sent or
 * currently-sending notification sends nothing.
 */
export async function retryRejectionNotification(
  applicantId: string,
  documentId: string,
  officeBranch: Branch,
): Promise<OfficeRetryRejectionNotificationResult> {
  if (!isValidUuid(applicantId) || !isValidUuid(documentId)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_retry_document_rejection_notification", {
    p_applicant_id: applicantId,
    p_document_id: documentId,
    p_office_branch: officeBranch,
  });

  if (error) {
    console.error("Failed to retry document rejection notification", { code: error.code ?? "UNKNOWN" });
    return { success: false, error: mapMutationError(error.code) };
  }

  const row = ((data ?? []) as RejectRpcRow[])[0];
  if (!row) {
    console.error("Failed to retry document rejection notification", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true, notification: await deliverRejectionNotification(applicantId, row) };
}

/**
 * Ids of currently rejected documents whose rejection email still needs
 * sending (failed or stale). A secondary indicator for the Office
 * document list: on any failure it degrades to "none" (logged) rather
 * than breaking the applicant page.
 */
export async function listUnsentRejectionNotificationDocumentIds(
  applicantId: string,
  officeBranch: Branch,
): Promise<string[]> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_list_unsent_rejection_notifications", {
    p_applicant_id: applicantId,
    p_office_branch: officeBranch,
  });

  if (error) {
    console.error("Failed to list unsent rejection notifications", { code: error.code ?? "UNKNOWN" });
    return [];
  }

  return ((data ?? []) as { document_id: string }[]).map((row) => row.document_id);
}

export type OfficeDocumentHistoryItem = {
  documentId: string;
  requirementId: string;
  documentType: string;
  status: "uploaded" | "verified" | "rejected" | "superseded";
  originalFilename: string | null;
  uploadedAt: string;
  verifiedAt: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  /** Vorseite/Rückseite of a replaced permit file; null for every other document and for older unlabeled files. */
  side?: DocumentSide | null;
};

type OfficeGetApplicantDocumentHistoryRpcRow = {
  document_id: string;
  requirement_id: string;
  document_type: string;
  status: OfficeDocumentHistoryItem["status"];
  original_filename: string | null;
  uploaded_at: string;
  verified_at: string | null;
  rejected_at: string | null;
  rejection_reason: string | null;
};

/**
 * Loads every superseded (historical, replaced) document for an
 * applicant via office_get_applicant_document_history — a currently
 * active document (uploaded/verified/rejected) is never returned here;
 * it's already visible via listOfficeApplicantDocuments's own current-
 * state read (unchanged from Ticket 5.13.2C). Throws on infrastructure
 * failure, exactly like getOfficeApplicantDetail() — this is always
 * called for an applicant the caller already knows exists (the detail
 * page only calls this after the main detail load succeeds), so a
 * P0002 here would itself be an unexpected, infrastructure-level
 * inconsistency, not an ordinary "not found" outcome.
 */
export async function getOfficeApplicantDocumentHistory(
  applicantId: string,
  officeBranch: Branch,
): Promise<OfficeDocumentHistoryItem[]> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_applicant_document_history", {
    p_applicant_id: applicantId,
    p_office_branch: officeBranch,
  });

  if (error) {
    console.error("Failed to load office applicant document history", {
      code: error.code ?? "UNKNOWN",
    });
    throw new Error("Failed to load office applicant document history");
  }

  const rows = (data ?? []) as OfficeGetApplicantDocumentHistoryRpcRow[];
  const sideByDocumentId = await loadHistorySides(
    supabase,
    applicantId,
    rows.filter((row) => isSidedDocumentType(row.document_type)).map((row) => row.document_id),
  );
  // Retired document types (Ticket P1) never appear in Office, history
  // included.
  return rows.filter((row) => isActiveDocumentType(row.document_type)).map((row) => ({
    documentId: row.document_id,
    requirementId: row.requirement_id,
    documentType: row.document_type,
    status: row.status,
    originalFilename: row.original_filename,
    uploadedAt: row.uploaded_at,
    verifiedAt: row.verified_at,
    rejectedAt: row.rejected_at,
    rejectionReason: row.rejection_reason,
    side: sideByDocumentId.get(row.document_id) ?? null,
  }));
}

/**
 * Display only: which side each replaced permit file was. The history RPC
 * does not return it, so it is read with one plain, applicant-scoped
 * select; any failure just means no side label is shown.
 */
async function loadHistorySides(
  supabase: ReturnType<typeof createAdminClient>,
  applicantId: string,
  documentIds: string[],
): Promise<Map<string, DocumentSide | null>> {
  const result = new Map<string, DocumentSide | null>();
  if (documentIds.length === 0) {
    return result;
  }
  try {
    const { data } = await supabase.from("applicant_documents").select("id, side").eq("applicant_id", applicantId).in("id", documentIds);
    for (const row of data ?? []) {
      result.set(row.id as string, toDocumentSide(row.side));
    }
  } catch {
    // display-only enrichment
  }
  return result;
}

type OwnedOfficeDocumentRow = {
  storagePath: string;
  status: string;
};

const DOWNLOADABLE_STATUSES = new Set(["uploaded", "verified", "rejected", "superseded"]);

/**
 * Loads exactly the document metadata needed to authorize a download —
 * filtering by both id and applicant_id in the same query, same
 * ownership-oracle avoidance as lib/applicants/document-service.ts's
 * loadOwnedDocumentRow (a document that exists but belongs to another
 * applicant is indistinguishable from one that doesn't exist).
 * Broader than the applicant-facing DOWNLOADABLE_STATUSES: Office may
 * also open a 'superseded' (historical) document for review context —
 * only 'pending_upload' (never confirmed, Storage object not
 * guaranteed to exist/match) is excluded.
 *
 * Unlike every other Office applicant-scoped read/write, this path
 * never goes through an office_* RPC (it reads applicant_documents
 * directly via the granted service_role columns) — so the branch check
 * has to happen here in application code rather than inside a
 * SECURITY DEFINER function. A branch mismatch is folded into the same
 * null result as "document not found" below, for the same
 * ownership-oracle reason: an Office user probing another branch's
 * document id must see an outcome indistinguishable from a made-up id.
 */
async function loadOwnedOfficeDocumentRow(
  applicantId: string,
  documentId: string,
  officeBranch: Branch,
): Promise<OwnedOfficeDocumentRow | null> {
  const supabase = createAdminClient();

  const { data: profile, error: profileError } = await supabase
    .from("applicant_profiles")
    .select("branch")
    .eq("applicant_id", applicantId)
    .maybeSingle();

  if (profileError) {
    console.error("Failed to load applicant branch for document access check", {
      code: profileError.code ?? "UNKNOWN",
    });
    return null;
  }

  if (!profile || profile.branch !== officeBranch) {
    return null;
  }

  const { data, error } = await supabase
    .from("applicant_documents")
    .select("storage_path, status, document_type")
    .eq("id", documentId)
    .eq("applicant_id", applicantId)
    .maybeSingle();

  if (error) {
    console.error("Failed to load owned office document row", { code: error.code ?? "UNKNOWN" });
    return null;
  }

  // A retired document type (Ticket P1) is treated exactly like a
  // nonexistent document: Office can never open it, even via a stale or
  // hand-crafted document id.
  if (!data || !isActiveDocumentType(data.document_type)) {
    return null;
  }

  return { storagePath: data.storage_path, status: data.status };
}

export type OfficeDocumentDownloadResult =
  | { success: true; signedUrl: string }
  | { success: false; error: string };

/**
 * Creates a short-lived signed URL for an Office-authorized view of one
 * applicant's document — never a permanent/public URL, never the
 * storage_path itself, and never the service-role key. Ownership/
 * existence and downloadable-state are both checked before any Storage
 * call, via loadOwnedOfficeDocumentRow above.
 *
 * Deliberately no `download: true`: that option forces a
 * Content-Disposition: attachment response, which makes the browser
 * treat the response as a file download rather than a navigable page —
 * the "Öffnen" button opens the document for viewing in a new tab (a
 * PNG/PDF renders inline), matching its label, not "Herunterladen"
 * (download). The signed URL is still served from Supabase Storage's
 * own origin, not this app's, so an uploaded file rendered inline
 * cannot access this app's session/cookies even in the worst case.
 */
export async function getOfficeDocumentDownloadUrl(
  applicantId: string,
  documentId: string,
  officeBranch: Branch,
): Promise<OfficeDocumentDownloadResult> {
  if (!isValidUuid(applicantId) || !isValidUuid(documentId)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const row = await loadOwnedOfficeDocumentRow(applicantId, documentId, officeBranch);
  if (!row || !DOWNLOADABLE_STATUSES.has(row.status)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const supabase = createAdminClient();
  const { data, error } = await supabase.storage
    .from(DOCUMENT_BUCKET)
    .createSignedUrl(row.storagePath, DOWNLOAD_URL_EXPIRY_SECONDS);

  if (error || !data) {
    console.error("Failed to create office document download URL", {
      code: error?.name ?? "UNKNOWN",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true, signedUrl: toPublicStorageUrl(data.signedUrl) };
}
