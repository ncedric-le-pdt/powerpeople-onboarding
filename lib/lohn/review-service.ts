import "server-only";
import { toDocumentSide, type DocumentSide } from "@/lib/onboarding/document-sides";
import { createAdminClient } from "@/lib/supabase/admin";
import { toPublicStorageUrl } from "@/lib/supabase/urls";
import {
  deliverRejectionNotification,
  type RejectionNotificationStatus,
  type RejectRpcRow,
} from "@/lib/office/document-review-service";

// Every function takes the Lohn user's id from the verified session
// (lib/lohn/session.ts). It is never combined with a caller-supplied
// branch: the lohn_* RPCs resolve the branch from lohn_users themselves
// and fail closed (42501) for an id that is not a Lohn user.

const GENERIC_ERROR_MESSAGE = "Die Aktion konnte nicht durchgeführt werden. Bitte versuchen Sie es erneut.";
const STALE_STATE_ERROR_MESSAGE =
  "Dieses Dokument befindet sich nicht mehr in einem prüfbaren Zustand. Bitte laden Sie die Seite neu.";
const EXPORT_RUNNING_ERROR_MESSAGE =
  "Für diese Person läuft gerade ein Zvoove-Export. Bitte versuchen Sie es in einigen Minuten erneut.";
const INVALID_REASON_ERROR_MESSAGE = "Bitte geben Sie einen gültigen Ablehnungsgrund an.";
const UNCHECKED_DOCUMENTS_ERROR_MESSAGE =
  "Es gibt noch Dokumente, die geprüft werden müssen. Bitte laden Sie die Seite neu und prüfen Sie alle aktuellen Dokumente.";
const NOT_AVAILABLE_ERROR_MESSAGE = "Diese Bewerber:in steht nicht mehr zur Prüfung an. Bitte laden Sie die Seite neu.";

const DOCUMENT_BUCKET = "applicant-documents";
const DOWNLOAD_URL_EXPIRY_SECONDS = 300;
const MAX_REJECTION_REASON_LENGTH = 1000;

export const LOHN_LIST_PAGE_SIZE = 25;
export const LOHN_DASHBOARD_LIST_SIZE = 5;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidLohnUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/**
 * "exported" = awaiting the first Lohn review, "recent" = Hochgeladen (uploaded documents await review),
 * "pending" = processed by Lohn with only outstanding requirements (Noch nicht hochgeladen), "completed" = Erledigt.
 */
export type LohnReviewState = "exported" | "recent" | "pending" | "completed";

export function isLohnReviewState(value: string): value is LohnReviewState {
  return value === "exported" || value === "recent" || value === "completed";
}

export type LohnReviewCounts = {
  exported: number;
  /** Hochgeladen: applicants with uploaded documents awaiting Lohn review. */
  recent: number;
  completed: number;
  /** Applicants whose only open work is outstanding requirements. */
  pending: number;
  /** Nachreichung offen: distinct applicants in Hochgeladen and/or Noch nicht hochgeladen. */
  nachreichung: number;
  /** Outstanding requirements (rows of Noch nicht hochgeladen). */
  outstandingItems: number;
};

export type LohnReviewListItem = {
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  state: LohnReviewState;
  exportedAt: string | null;
  lastCompletedAt: string | null;
  lastDocumentExportAt: string | null;
  newDocumentCount: number;
  activityAt: string | null;
  personalnummer: string | null;
  outstandingCount: number;
};

export type LohnReviewList = {
  items: LohnReviewListItem[];
  totalCount: number;
  page: number;
  pageSize: number;
};

type ListRpcItem = {
  applicant_id: string;
  first_name: string | null;
  last_name: string | null;
  state: LohnReviewState;
  exported_at: string | null;
  last_completed_at: string | null;
  last_document_export_at: string | null;
  new_document_count: number;
  activity_at: string | null;
  personalnummer?: string | null;
  outstanding_count?: number;
};

export const LOHN_SEARCH_MAX_LENGTH = 100;

/** Normalizes the `search` URL param: first value, trimmed, whitespace collapsed, max 100 chars, empty -> null. */
export function parseLohnSearch(raw: string | string[] | undefined): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return null;
  const normalized = value.replace(/\s+/g, " ").trim().slice(0, LOHN_SEARCH_MAX_LENGTH).trim();
  return normalized === "" ? null : normalized;
}

export function parseLohnListPage(raw: string | string[] | undefined): number {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || !/^\d{1,6}$/.test(value)) return 1;
  const page = Number.parseInt(value, 10);
  return page >= 1 ? page : 1;
}

export async function getLohnReviewCounts(lohnUserId: string): Promise<LohnReviewCounts> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("lohn_get_review_counts", { p_lohn_user_id: lohnUserId });

  if (error) {
    console.error("Failed to load lohn review counts", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to load lohn review counts");
  }

  const row = ((data ?? []) as {
    exported_count: number | string;
    recent_count: number | string;
    completed_count: number | string;
    pending_count: number | string;
    nachreichung_count: number | string;
    outstanding_item_count: number | string;
  }[])[0];
  if (!row) {
    throw new Error("Failed to load lohn review counts");
  }

  return {
    exported: Number(row.exported_count),
    recent: Number(row.recent_count),
    completed: Number(row.completed_count),
    pending: Number(row.pending_count),
    nachreichung: Number(row.nachreichung_count),
    outstandingItems: Number(row.outstanding_item_count),
  };
}

export async function listLohnReviews(
  lohnUserId: string,
  state: LohnReviewState,
  page: number,
  pageSize: number = LOHN_LIST_PAGE_SIZE,
  search: string | null = null,
): Promise<LohnReviewList> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("lohn_list_reviews", {
    p_lohn_user_id: lohnUserId,
    p_state: state,
    p_page: page,
    p_page_size: pageSize,
    p_search: search,
  });

  if (error) {
    console.error("Failed to list lohn reviews", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to list lohn reviews");
  }

  const row = ((data ?? []) as { items: unknown; total_count: number | string }[])[0];
  if (!row) {
    throw new Error("Failed to list lohn reviews");
  }

  const items = ((row.items ?? []) as ListRpcItem[]).map((item) => ({
    applicantId: item.applicant_id,
    firstName: item.first_name,
    lastName: item.last_name,
    state: item.state,
    exportedAt: item.exported_at,
    lastCompletedAt: item.last_completed_at,
    lastDocumentExportAt: item.last_document_export_at,
    newDocumentCount: item.new_document_count,
    activityAt: item.activity_at,
    personalnummer: item.personalnummer ?? null,
    outstandingCount: item.outstanding_count ?? 0,
  }));

  return { items, totalCount: Number(row.total_count), page, pageSize };
}

export type LohnOutstandingReason =
  | "missing"
  | "requested"
  | "rejected_by_office"
  | "rejected_by_lohn"
  | "awaiting_applicant";

/** One outstanding requirement of an applicant Lohn has already processed ("Noch nicht hochgeladen"). */
export type LohnOutstandingItem = {
  kind: "document" | "information_request";
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  personalnummer: string | null;
  requirementId: string | null;
  requestId: string | null;
  documentType: string | null;
  reason: LohnOutstandingReason;
  /** Since when the requirement is open (request / rejection / submission time). */
  since: string | null;
  notificationFailed: boolean;
  /** The question of an information request. */
  message: string | null;
};

export type LohnOutstandingList = {
  items: LohnOutstandingItem[];
  /** Requirements (rows). */
  totalCount: number;
  /** Distinct applicants behind them. */
  applicantCount: number;
  page: number;
  pageSize: number;
};

type OutstandingRpcItem = {
  kind: "document" | "information_request";
  applicant_id: string;
  first_name: string | null;
  last_name: string | null;
  personalnummer: string | null;
  requirement_id: string | null;
  request_id: string | null;
  document_type: string | null;
  reason: LohnOutstandingReason;
  since: string | null;
  notification_failed: boolean | null;
  message: string | null;
};

export async function listLohnOutstandingRequirements(
  lohnUserId: string,
  page: number,
  pageSize: number = LOHN_LIST_PAGE_SIZE,
  search: string | null = null,
): Promise<LohnOutstandingList> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("lohn_list_outstanding_requirements", {
    p_lohn_user_id: lohnUserId,
    p_page: page,
    p_page_size: pageSize,
    p_search: search,
  });

  if (error) {
    console.error("Failed to list lohn outstanding requirements", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to list lohn outstanding requirements");
  }

  const row = ((data ?? []) as { items: unknown; total_count: number | string; applicant_count: number | string }[])[0];
  if (!row) {
    throw new Error("Failed to list lohn outstanding requirements");
  }

  const items = ((row.items ?? []) as OutstandingRpcItem[]).map((item) => ({
    kind: item.kind,
    applicantId: item.applicant_id,
    firstName: item.first_name,
    lastName: item.last_name,
    personalnummer: item.personalnummer ?? null,
    requirementId: item.requirement_id,
    requestId: item.request_id,
    documentType: item.document_type,
    reason: item.reason,
    since: item.since,
    notificationFailed: item.notification_failed === true,
    message: item.message,
  }));

  return { items, totalCount: Number(row.total_count), applicantCount: Number(row.applicant_count), page, pageSize };
}

export type LohnRequirementResolution = "not_required" | "done_externally";
export type LohnResolveRequirementResult = { success: true; changed: boolean } | { success: false; error: string };

const RESOLVE_REASON_ERROR_MESSAGE = "Bitte geben Sie einen Grund mit 5 bis 500 Zeichen an.";
const RESOLVE_STALE_ERROR_MESSAGE =
  "Diese Anforderung ist nicht mehr offen. Bitte laden Sie die Seite neu.";
const MIN_RESOLUTION_REASON_LENGTH = 5;
const MAX_RESOLUTION_REASON_LENGTH = 500;

function mapResolveError(code: string | undefined): string {
  if (code === "P0004") return RESOLVE_REASON_ERROR_MESSAGE;
  if (code === "P0003" || code === "P0002") return RESOLVE_STALE_ERROR_MESSAGE;
  return GENERIC_ERROR_MESSAGE;
}

/**
 * "Nicht erforderlich" / "Erledigt" for one outstanding document requirement. The reason is mandatory and stored
 * with the actor; branch and Lohn authorization are enforced by the database from the verified Lohn user id.
 */
export async function resolveLohnRequirement(
  lohnUserId: string,
  applicantId: string,
  requirementId: string,
  resolution: LohnRequirementResolution,
  reason: string,
): Promise<LohnResolveRequirementResult> {
  const trimmed = reason.trim();
  if (!isValidLohnUuid(applicantId) || !isValidLohnUuid(requirementId)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }
  if (trimmed.length < MIN_RESOLUTION_REASON_LENGTH || trimmed.length > MAX_RESOLUTION_REASON_LENGTH) {
    return { success: false, error: RESOLVE_REASON_ERROR_MESSAGE };
  }

  const { data, error } = await createAdminClient().rpc("lohn_resolve_outstanding_requirement", {
    p_lohn_user_id: lohnUserId,
    p_applicant_id: applicantId,
    p_requirement_id: requirementId,
    p_resolution: resolution,
    p_reason: trimmed,
  });

  if (error) {
    console.error("Failed to resolve lohn requirement", { code: error.code ?? "UNKNOWN" });
    return { success: false, error: mapResolveError(error.code) };
  }
  const outcome = ((data ?? []) as { outcome: string }[])[0]?.outcome;
  if (outcome !== "marked" && outcome !== "completed" && outcome !== "already_marked" && outcome !== "already_completed") {
    console.error("Failed to resolve lohn requirement", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }
  return { success: true, changed: outcome === "marked" || outcome === "completed" };
}

/** The same for an information request that still waits for the applicant's answer. */
export async function closeLohnInformationRequest(
  lohnUserId: string,
  applicantId: string,
  requestId: string,
  resolution: LohnRequirementResolution,
  reason: string,
): Promise<LohnResolveRequirementResult> {
  const trimmed = reason.trim();
  if (!isValidLohnUuid(applicantId) || !isValidLohnUuid(requestId)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }
  if (trimmed.length < MIN_RESOLUTION_REASON_LENGTH || trimmed.length > MAX_RESOLUTION_REASON_LENGTH) {
    return { success: false, error: RESOLVE_REASON_ERROR_MESSAGE };
  }

  const { data, error } = await createAdminClient().rpc("lohn_close_information_request", {
    p_lohn_user_id: lohnUserId,
    p_applicant_id: applicantId,
    p_request_id: requestId,
    p_resolution: resolution,
    p_reason: trimmed,
  });

  if (error) {
    console.error("Failed to close lohn information request", { code: error.code ?? "UNKNOWN" });
    return { success: false, error: mapResolveError(error.code) };
  }
  const outcome = ((data ?? []) as { outcome: string }[])[0]?.outcome;
  if (outcome !== "closed" && outcome !== "already_closed") {
    console.error("Failed to close lohn information request", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }
  return { success: true, changed: outcome === "closed" };
}

export type LohnApplicantReview = {
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  email: string;
  personalnummer: string | null;
  zvooveResourceType: "candidate" | "employee" | null;
  state: LohnReviewState;
  exportedAt: string | null;
  lastCompletedAt: string | null;
  lastCompletedByName: string | null;
  newDocumentCount: number;
};

export type GetLohnApplicantReviewResult =
  | { status: "found"; review: LohnApplicantReview }
  | { status: "not_found" };

/**
 * `not_found` covers a missing applicant, an applicant in another
 * branch and an applicant that is not (or no longer) a Lohn work item —
 * the database deliberately does not distinguish them. Anything else
 * (including 42501 for a non-Lohn caller) throws.
 */
export async function getLohnApplicantReview(
  lohnUserId: string,
  applicantId: string,
): Promise<GetLohnApplicantReviewResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("lohn_get_applicant_review", {
    p_lohn_user_id: lohnUserId,
    p_applicant_id: applicantId,
  });

  if (error) {
    if (error.code === "P0002") {
      return { status: "not_found" };
    }
    console.error("Failed to load lohn applicant review", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to load lohn applicant review");
  }

  const row = ((data ?? []) as {
    applicant_id: string;
    first_name: string | null;
    last_name: string | null;
    email: string;
    personalnummer: string | null;
    zvoove_resource_type: "candidate" | "employee" | null;
    state: LohnReviewState;
    exported_at: string | null;
    last_completed_at: string | null;
    last_completed_by_name: string | null;
    new_document_count: number;
  }[])[0];

  if (!row) {
    return { status: "not_found" };
  }

  return {
    status: "found",
    review: {
      applicantId: row.applicant_id,
      firstName: row.first_name,
      lastName: row.last_name,
      email: row.email,
      personalnummer: row.personalnummer,
      zvooveResourceType: row.zvoove_resource_type,
      state: row.state,
      exportedAt: row.exported_at,
      lastCompletedAt: row.last_completed_at,
      lastCompletedByName: row.last_completed_by_name,
      newDocumentCount: row.new_document_count,
    },
  };
}

export type LohnDecision = "accepted" | "rejected";

export type LohnReviewDocument = {
  documentId: string;
  requirementId: string | null;
  documentType: string;
  status: "uploaded" | "verified" | "rejected" | "superseded";
  isCurrent: boolean;
  originalFilename: string | null;
  uploadedAt: string;
  verifiedAt: string | null;
  rejectionReason: string | null;
  exportedAt: string | null;
  zvooveContactId: number | null;
  zvooveContactDbId: number | null;
  /** Lohn already acknowledged this exact exported version at an earlier completion. */
  isAcknowledged: boolean;
  lohnDecision: LohnDecision | null;
  lohnDecisionReason: string | null;
  lohnDecisionAt: string | null;
  lohnDecisionByName: string | null;
  notificationUnsent: boolean;
  /** Front/back of a permit document — display only; null for other types and older files. */
  side?: DocumentSide | null;
};

type DocumentsRpcRow = {
  document_id: string;
  requirement_id: string | null;
  document_type: string;
  status: LohnReviewDocument["status"];
  is_current: boolean;
  original_filename: string | null;
  uploaded_at: string;
  verified_at: string | null;
  rejection_reason: string | null;
  exported_at: string | null;
  zvoove_contact_id: number | null;
  zvoove_contact_db_id: number | null;
  is_acknowledged: boolean;
  lohn_decision: LohnDecision | null;
  lohn_decision_reason: string | null;
  lohn_decision_at: string | null;
  lohn_decision_by_name: string | null;
  notification_unsent: boolean;
};

/**
 * Front/back side per document — display only (the Lohn review rules do not
 * read it). A plain select of one column; any failure means no label.
 */
async function loadDocumentSides(
  supabase: ReturnType<typeof createAdminClient>,
  documentIds: string[],
): Promise<Map<string, DocumentSide | null>> {
  const result = new Map<string, DocumentSide | null>();
  if (documentIds.length === 0) {
    return result;
  }
  try {
    const { data } = await supabase.from("applicant_documents").select("id, side").in("id", documentIds);
    for (const row of data ?? []) {
      result.set(row.id as string, toDocumentSide(row.side));
    }
  } catch {
    // display-only enrichment
  }
  return result;
}

export async function getLohnReviewDocuments(lohnUserId: string, applicantId: string): Promise<LohnReviewDocument[]> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("lohn_get_review_documents", {
    p_lohn_user_id: lohnUserId,
    p_applicant_id: applicantId,
  });

  if (error) {
    console.error("Failed to load lohn review documents", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to load lohn review documents");
  }

  const rows = (data ?? []) as DocumentsRpcRow[];
  const sideByDocumentId = await loadDocumentSides(
    supabase,
    rows.map((row) => row.document_id),
  );

  return rows.map((row) => ({
    side: sideByDocumentId.get(row.document_id) ?? null,
    documentId: row.document_id,
    requirementId: row.requirement_id,
    documentType: row.document_type,
    status: row.status,
    isCurrent: row.is_current,
    originalFilename: row.original_filename,
    uploadedAt: row.uploaded_at,
    verifiedAt: row.verified_at,
    rejectionReason: row.rejection_reason,
    exportedAt: row.exported_at,
    zvooveContactId: row.zvoove_contact_id,
    zvooveContactDbId: row.zvoove_contact_db_id,
    isAcknowledged: row.is_acknowledged,
    lohnDecision: row.lohn_decision,
    lohnDecisionReason: row.lohn_decision_reason,
    lohnDecisionAt: row.lohn_decision_at,
    lohnDecisionByName: row.lohn_decision_by_name,
    notificationUnsent: row.notification_unsent,
  }));
}

export type LohnReviewProgress = {
  /** Current, Office-verified, successfully exported versions available to Lohn. */
  total: number;
  accepted: number;
  /** Acknowledged by an earlier completion without an explicit decision. */
  grandfathered: number;
  /** The only state that blocks completion. */
  unchecked: number;
  /** Lohn-rejected current versions: reviewed, never blocking. */
  lohnRejectedOpen: number;
  canComplete: boolean;
  blockingReason: "unchecked" | null;
};

export type GetLohnReviewProgressResult =
  | { status: "found"; progress: LohnReviewProgress }
  | { status: "not_found" };

/**
 * Authoritative review progress (lohn_get_review_progress); nothing is
 * recomputed here. `not_found` is the database's P0002 (missing, other
 * branch, or no longer a Lohn work item). Every other failure throws:
 * progress decides whether completion is offered, so it is never
 * defaulted to "can complete" or "cannot complete".
 */
export async function getLohnReviewProgress(
  lohnUserId: string,
  applicantId: string,
): Promise<GetLohnReviewProgressResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("lohn_get_review_progress", {
    p_lohn_user_id: lohnUserId,
    p_applicant_id: applicantId,
  });

  if (error) {
    if (error.code === "P0002") {
      return { status: "not_found" };
    }
    console.error("Failed to load lohn review progress", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to load lohn review progress");
  }

  const row = ((data ?? []) as {
    total: number;
    accepted: number;
    grandfathered: number;
    unchecked: number;
    lohn_rejected_open: number;
    can_complete: boolean;
    blocking_reason: "unchecked" | null;
  }[])[0];

  if (!row) {
    console.error("Failed to load lohn review progress", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to load lohn review progress");
  }

  return {
    status: "found",
    progress: {
      total: row.total,
      accepted: row.accepted,
      grandfathered: row.grandfathered,
      unchecked: row.unchecked,
      lohnRejectedOpen: row.lohn_rejected_open,
      canComplete: row.can_complete,
      blockingReason: row.blocking_reason,
    },
  };
}

function mapMutationError(code: string | undefined): string {
  if (code === "P0003") return STALE_STATE_ERROR_MESSAGE;
  if (code === "P0002") return NOT_AVAILABLE_ERROR_MESSAGE;
  if (code === "P0005") return EXPORT_RUNNING_ERROR_MESSAGE;
  // Completion gate (lohn_complete_applicant_review, hint 'unchecked_documents').
  if (code === "P0007") return UNCHECKED_DOCUMENTS_ERROR_MESSAGE;
  return GENERIC_ERROR_MESSAGE;
}

export type LohnCompleteReviewResult =
  | { success: true; changed: boolean }
  | { success: false; error: string };

/**
 * "Als erledigt markieren". `seenDocumentIds` are the exported document
 * versions the page showed; only those are acknowledged (see
 * lohn_complete_applicant_review). Repeated calls are harmless.
 */
export async function completeLohnReview(
  lohnUserId: string,
  applicantId: string,
  seenDocumentIds: string[],
): Promise<LohnCompleteReviewResult> {
  if (!isValidLohnUuid(applicantId) || !seenDocumentIds.every(isValidLohnUuid)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("lohn_complete_applicant_review", {
    p_lohn_user_id: lohnUserId,
    p_applicant_id: applicantId,
    p_acknowledged_document_ids: seenDocumentIds,
  });

  if (error) {
    console.error("Failed to complete lohn review", { code: error.code ?? "UNKNOWN" });
    return { success: false, error: mapMutationError(error.code) };
  }

  const row = ((data ?? []) as { completion_id: string; changed: boolean }[])[0];
  if (!row) {
    console.error("Failed to complete lohn review", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true, changed: row.changed };
}

export type LohnCheckDocumentResult = { success: true } | { success: false; error: string };

export async function checkLohnDocument(
  lohnUserId: string,
  applicantId: string,
  documentId: string,
): Promise<LohnCheckDocumentResult> {
  if (!isValidLohnUuid(applicantId) || !isValidLohnUuid(documentId)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const supabase = createAdminClient();
  const { error } = await supabase.rpc("lohn_check_document", {
    p_lohn_user_id: lohnUserId,
    p_applicant_id: applicantId,
    p_document_id: documentId,
  });

  if (error) {
    console.error("Failed to check lohn document", { code: error.code ?? "UNKNOWN" });
    return { success: false, error: mapMutationError(error.code) };
  }

  return { success: true };
}

export type LohnRejectDocumentResult =
  | { success: true; notification: RejectionNotificationStatus; rejectionReason: string }
  | { success: false; error: string };

/**
 * Lohn rejection of an exported document. The database commits the
 * rejection, the Lohn decision and the Nachreichung-opening reminder in
 * one transaction; the applicant email (secure hashed token, expiry,
 * escaped reason) is then sent by the same code path Office rejections
 * use. A send failure never undoes the rejection and stays retryable.
 */
export async function rejectLohnDocument(
  lohnUserId: string,
  applicantId: string,
  documentId: string,
  rejectionReason: string,
): Promise<LohnRejectDocumentResult> {
  if (!isValidLohnUuid(applicantId) || !isValidLohnUuid(documentId)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const trimmedReason = rejectionReason.trim();
  if (trimmedReason === "" || trimmedReason.length > MAX_REJECTION_REASON_LENGTH) {
    return { success: false, error: INVALID_REASON_ERROR_MESSAGE };
  }

  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("lohn_reject_document_and_request_replacement", {
    p_lohn_user_id: lohnUserId,
    p_applicant_id: applicantId,
    p_document_id: documentId,
    p_rejection_reason: trimmedReason,
  });

  if (error) {
    console.error("Failed to reject lohn document", { code: error.code ?? "UNKNOWN" });
    if (error.code === "P0004") {
      return { success: false, error: INVALID_REASON_ERROR_MESSAGE };
    }
    return { success: false, error: mapMutationError(error.code) };
  }

  const row = ((data ?? []) as RejectRpcRow[])[0];
  if (!row) {
    console.error("Failed to reject lohn document", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const notification = await deliverRejectionNotification(applicantId, row);
  return { success: true, notification, rejectionReason: row.rejection_reason };
}

export type LohnRetryNotificationResult =
  | { success: true; notification: RejectionNotificationStatus }
  | { success: false; error: string };

export async function retryLohnRejectionNotification(
  lohnUserId: string,
  applicantId: string,
  documentId: string,
): Promise<LohnRetryNotificationResult> {
  if (!isValidLohnUuid(applicantId) || !isValidLohnUuid(documentId)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("lohn_retry_rejection_notification", {
    p_lohn_user_id: lohnUserId,
    p_applicant_id: applicantId,
    p_document_id: documentId,
  });

  if (error) {
    console.error("Failed to retry lohn rejection notification", { code: error.code ?? "UNKNOWN" });
    return { success: false, error: mapMutationError(error.code) };
  }

  const row = ((data ?? []) as RejectRpcRow[])[0];
  if (!row) {
    console.error("Failed to retry lohn rejection notification", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true, notification: await deliverRejectionNotification(applicantId, row) };
}

export type LohnDocumentDownloadResult =
  | { success: true; signedUrl: string }
  | { success: false; error: string };

/**
 * Short-lived signed URL for a document of an applicant in the caller's
 * branch (authorized by lohn_get_document_storage_path, which also
 * requires the applicant to be a Lohn work item). The storage path never
 * leaves the server.
 */
export async function getLohnDocumentDownloadUrl(
  lohnUserId: string,
  applicantId: string,
  documentId: string,
): Promise<LohnDocumentDownloadResult> {
  if (!isValidLohnUuid(applicantId) || !isValidLohnUuid(documentId)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const supabase = createAdminClient();
  const { data: path, error: pathError } = await supabase.rpc("lohn_get_document_storage_path", {
    p_lohn_user_id: lohnUserId,
    p_applicant_id: applicantId,
    p_document_id: documentId,
  });

  if (pathError || typeof path !== "string") {
    console.error("Failed to authorize lohn document download", { code: pathError?.code ?? "UNKNOWN" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const { data, error } = await supabase.storage.from(DOCUMENT_BUCKET).createSignedUrl(path, DOWNLOAD_URL_EXPIRY_SECONDS);

  if (error || !data) {
    console.error("Failed to create lohn document download URL", { code: error?.name ?? "UNKNOWN" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true, signedUrl: toPublicStorageUrl(data.signedUrl) };
}
