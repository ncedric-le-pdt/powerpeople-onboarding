import "server-only";
import { exportApplicantToZvoove } from "@/lib/zvoove/outbound/export-service";
import { exportDocumentsForApplicant, type DocumentsOnlyExportOutcome } from "@/lib/zvoove/outbound/document-only-export-service";
import {
  attestDocumentAbsent,
  reconcileUncertainDocumentExport,
  type DocumentReconciliationOutcome,
} from "@/lib/zvoove/outbound/document-reconciliation-service";
import {
  attestReceiptAbsent,
  reconcileUncertainReceiptExport,
} from "@/lib/zvoove/outbound/receipt-reconciliation-service";
import type {
  DocumentExportIssue,
  DocumentExportStateEntry,
  DocumentFailureStage,
  DocumentIssueReason,
  ExportErrorCode,
  ExportOutcome,
} from "@/lib/zvoove/outbound/errors";
import type { Branch } from "@/lib/data/branches";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Closed, Office-facing vocabulary for the structured Zvoove export
// (Ticket T9.3) — deliberately narrower than lib/zvoove/outbound/errors.ts's
// own ExportErrorCode/ExportOutcome, which stay internal to the T9.2
// service. Nothing beyond this fixed set (no raw ExportErrorCode, no
// attemptedFields, no Personalnummer, no Zvoove resource id/type, no
// claim token) ever crosses this boundary into the browser.
export type OfficeZvooveExportCode =
  | "exported"
  | "already_current"
  | "not_authorized"
  | "invalid_request"
  | "concurrent_export"
  | "export_unavailable"
  | "not_export_ready"
  | "data_invalid"
  | "identity_reconciliation_required"
  | "identity_unverified"
  | "response_incompatible"
  | "write_uncertain"
  | "write_unconfirmed"
  | "verification_failed"
  | "exported_documents_need_attention"
  | "unexpected_error";

export type OfficeZvooveExportWarning = "finalization_uncertain";

/** Where an export stopped, in Office terms. Closed vocabulary, never derived from a response. */
export type OfficeExportStage = "claim" | "identity" | "mapping" | "write" | "verification" | "documents" | "receipt";

/** One document that did not settle: its type, outcome and a safe reason/stage. No filename, id or response content. */
export type OfficeDocumentIssue = {
  documentType: string;
  outcome: "failed" | "reconciliation_required";
  reason?: DocumentIssueReason;
  stage?: DocumentFailureStage;
};

/** The stage an internal error code belongs to. */
export function stageForErrorCode(errorCode: ExportErrorCode): OfficeExportStage {
  switch (errorCode) {
    case "export_not_available":
    case "applicant_not_exportable":
      return "claim";
    case "personalnummer_mismatch":
    case "personalnummer_mismatch_after_fallback":
    case "personalnummer_unverified":
    case "personalnummer_name_match_unconfirmed":
    case "zvoove_identity_reconciliation_required":
    case "zvoove_read_failed":
    case "zvoove_response_incompatible":
    case "zvoove_link_reconciliation_failed":
      return "identity";
    case "unsupported_resource_type":
    case "invalid_country_mapping":
    case "invalid_iban":
    case "zvoove_mapping_failed":
    case "zvoove_validation_failed":
      return "mapping";
    case "zvoove_write_failed":
      return "write";
    case "zvoove_verification_failed":
      return "verification";
    case "document_reconciliation_incomplete":
      return "documents";
    case "unexpected_error":
      return "documents";
  }
  const _exhaustive: never = errorCode;
  return _exhaustive;
}

function toOfficeIssues(issues: DocumentExportIssue[]): OfficeDocumentIssue[] {
  return issues.map((issue) => ({
    documentType: issue.documentType,
    outcome: issue.outcome,
    ...(issue.reason ? { reason: issue.reason } : {}),
    ...(issue.failureStage ? { stage: issue.failureStage } : {}),
  }));
}

export type OfficeZvooveExportNextAction = "none" | "retry_later" | "correct_data" | "manual_review";

export type OfficeZvooveExportResult = {
  success: boolean;
  code: OfficeZvooveExportCode;
  nextAction: OfficeZvooveExportNextAction;
  warning?: OfficeZvooveExportWarning;
  /**
   * Per-document outcome of a full export whose structured phase
   * succeeded — lets the page show each document's Zvoove state without
   * re-reading. Only the applicant's own document ids and a closed
   * three-value state; never a filename, path, checksum or Zvoove id.
   */
  documentStates?: DocumentExportStateEntry[];
  failedStage?: OfficeExportStage;
  issues?: OfficeDocumentIssue[];
};

/**
 * Maps one T9.2 ExportErrorCode to its Office-facing code/nextAction —
 * shared by both the `claim_denied` and `failed` branches of
 * mapExportOutcome below, since the same code means the same thing to
 * Office regardless of which T9.2 orchestration stage produced it.
 *
 * export_not_available and applicant_not_exportable are only ever
 * actually produced via `claim_denied` (acquireExportClaim's own P0002/
 * P0003 mapping) — never via `failed` — but this function still handles
 * every ExportErrorCode value explicitly so it stays correct even if
 * that invariant is ever revisited on the T9.2 side.
 *
 * applicant_not_exportable gets its own distinct "not_export_ready" —
 * unlike export_not_available (which deliberately conflates nonexistent/
 * wrong-branch/no-link to avoid an existence oracle), workflow status is
 * already a visible field on the same applicant detail page this runs
 * from, so surfacing it here leaks nothing new.
 *
 * zvoove_read_failed and zvoove_link_reconciliation_failed are
 * deliberately NOT in the data_invalid bucket, despite both arising
 * during identity/link resolution: re-read against the actual T9.2
 * source, zvoove_read_failed (personalnummer-identity-resolver.ts) is
 * produced by ANY non-not_found Zvoove read failure — network, timeout,
 * server error, rate limiting, an expired/rotated API key, or a
 * malformed response — none of which is an applicant-data problem, and
 * telling Office to "correct the data" would be actively wrong.
 * zvoove_link_reconciliation_failed (export-claim-rpc.ts's
 * reconcileExportLink) collapses every RPC error condition, including
 * genuine infrastructure failures, into one undifferentiated signal with
 * no applicant-editable field involved at all. Both are honestly
 * uncertain/operational, not "retry with the same data and it will fail
 * the same way again" — they belong with unexpected_error.
 *
 * No `default` case: this switch is exhaustive over every current
 * ExportErrorCode member, verified by the trailing never-assignment
 * below. If a future ExportErrorCode value is added to T9.2 without a
 * corresponding case here, `errorCode`'s narrowed type at that point
 * will no longer be `never`, and `npx tsc --noEmit` fails — a silent,
 * un-reviewed fallback to "unexpected_error" for a brand new code is
 * exactly what this construction is built to prevent.
 */
function mapErrorCode(errorCode: ExportErrorCode): { code: OfficeZvooveExportCode; nextAction: OfficeZvooveExportNextAction } {
  switch (errorCode) {
    case "export_not_available":
      return { code: "export_unavailable", nextAction: "manual_review" };
    case "applicant_not_exportable":
      return { code: "not_export_ready", nextAction: "correct_data" };
    case "zvoove_identity_reconciliation_required":
    case "personalnummer_unverified":
    case "personalnummer_name_match_unconfirmed":
      return { code: "identity_reconciliation_required", nextAction: "manual_review" };
    case "zvoove_write_failed":
      // The HTTP PUT itself failed/errored — genuinely unknown whether
      // Zvoove processed it. Never claim "definitely not written".
      return { code: "write_uncertain", nextAction: "manual_review" };
    case "zvoove_verification_failed":
      // PUT succeeded per the HTTP layer, but the follow-up GET could
      // not confirm the result — the write may already have happened.
      return { code: "write_unconfirmed", nextAction: "manual_review" };
    case "personalnummer_mismatch":
    case "personalnummer_mismatch_after_fallback":
    case "unsupported_resource_type":
    case "invalid_country_mapping":
    case "invalid_iban":
    case "zvoove_mapping_failed":
    case "zvoove_validation_failed":
      return { code: "data_invalid", nextAction: "correct_data" };
    case "zvoove_read_failed":
      return { code: "identity_unverified", nextAction: "retry_later" };
    case "zvoove_response_incompatible":
      return { code: "response_incompatible", nextAction: "manual_review" };
    case "zvoove_link_reconciliation_failed":
    case "document_reconciliation_incomplete":
    case "unexpected_error":
      return { code: "unexpected_error", nextAction: "manual_review" };
  }

  const _exhaustive: never = errorCode;
  return _exhaustive;
}

/**
 * Pure translation from T9.2's internal ExportOutcome to the closed,
 * Office-safe result T9.4 will consume (Ticket T9.3). `finalizeFailed`
 * is handled independently, after the primary business outcome is
 * already fixed — it can only ever ADD a "finalization_uncertain"
 * warning, never change `success`/`code`/`nextAction`: a successful
 * export whose audit bookkeeping failed to record is still, truthfully,
 * a successful export.
 */
export function mapExportOutcome(outcome: ExportOutcome): OfficeZvooveExportResult {
  const warning: OfficeZvooveExportWarning | undefined =
    "finalizeFailed" in outcome && outcome.finalizeFailed === true ? "finalization_uncertain" : undefined;
  const warningField = warning ? { warning } : {};

  if (outcome.status === "concurrent_export") {
    // No write was attempted by this call — safe to say "try again
    // shortly", once the competing attempt finishes.
    return { success: false, code: "concurrent_export", nextAction: "retry_later" };
  }

  if (outcome.status === "claim_denied" || outcome.status === "failed") {
    const { code, nextAction } = mapErrorCode(outcome.errorCode);
    return { success: false, code, nextAction, failedStage: stageForErrorCode(outcome.errorCode), ...warningField };
  }

  if (outcome.status === "success") {
    return { success: true, code: "exported", nextAction: "none", documentStates: outcome.documentStates, ...warningField };
  }

  if (outcome.status === "already_current") {
    return { success: true, code: "already_current", nextAction: "none", documentStates: outcome.documentStates, ...warningField };
  }

  if (outcome.status === "partial_success") {
    // The structured data transferred (or was already current) and the
    // applicant IS now exported (zvoove_export_finalize_attempt, scope
    // 'full') — but at least one eligible document did not settle,
    // possibly one now sitting at reconciliation_required. Reported as a
    // success with its own code so the UI can say both things separately:
    // applicant transfer succeeded, some documents need attention.
    // Per-document detail travels as documentStates; outcome.documentIssues
    // (type + outcome) stays server-side.
    return {
      success: true,
      code: "exported_documents_need_attention",
      nextAction: "manual_review",
      failedStage: "documents",
      issues: toOfficeIssues(outcome.documentIssues),
      documentStates: outcome.documentStates,
      ...warningField,
    };
  }

  // outcome.status === "verification_failed": PUT + verification GET
  // both completed, but the intended values did not match. A write
  // definitely happened; manual review is required before any retry.
  return { success: false, code: "verification_failed", nextAction: "manual_review", failedStage: "verification", ...warningField };
}

/**
 * The T9.3 application boundary's only entry point into T9.2. Never
 * called with browser-supplied identity — officeUserId/officeBranch
 * must already be the server-verified caller's own session values (see
 * exportApplicantToZvooveAction). Validates applicantId's shape before
 * ever reaching T9.2 (defense-in-depth; T9.1's RPC would also safely
 * reject a malformed value, but this avoids a wasted claim-acquire
 * round trip for an obviously-invalid id).
 *
 * exportApplicantToZvoove's own parameter order is
 * (applicantId, officeBranch, officeUserId) — NOT the order this
 * function takes them in — verified directly against the committed T9.2
 * source before writing this call.
 *
 * No try/catch around the exportApplicantToZvoove call: T9.2's own
 * implementation already wraps its entire body in a catch-all that
 * converts any internal exception into a `failed`/`unexpected_error`
 * ExportOutcome before ever returning — it is contractually guaranteed
 * to resolve, never reject. Adding a second, redundant catch here would
 * be handling for a scenario that cannot happen.
 */
export async function requestZvooveExport(
  applicantId: string,
  officeUserId: string,
  officeBranch: Branch,
): Promise<OfficeZvooveExportResult> {
  if (!UUID_PATTERN.test(applicantId)) {
    return { success: false, code: "invalid_request", nextAction: "none" };
  }

  const outcome = await exportApplicantToZvoove(applicantId, officeBranch, officeUserId);
  return mapExportOutcome(outcome);
}

// ---------------------------------------------------------------------
// Documents-only export — later, explicit transfer of newly verified
// documents for an already exported applicant.
// ---------------------------------------------------------------------

// Closed, Office-facing vocabulary. Like the applicant export's, nothing
// beyond this set (no raw error code, resource id/type, claim token,
// Personalnummer) ever crosses this boundary into the browser.
export type OfficeZvooveDocumentExportCode =
  | "documents_exported"
  | "no_documents_to_export"
  | "documents_need_attention"
  | "not_authorized"
  | "invalid_request"
  | "concurrent_export"
  | "export_unavailable"
  | "not_exported"
  | "identity_reconciliation_required"
  | "identity_unverified"
  | "response_incompatible"
  | "unexpected_error";

export type OfficeZvooveDocumentExportResult = {
  success: boolean;
  code: OfficeZvooveDocumentExportCode;
  nextAction: OfficeZvooveExportNextAction;
  warning?: OfficeZvooveExportWarning;
  documentStates?: DocumentExportStateEntry[];
  /** Where the run stopped; present for a failure that stopped before or outside the per-document results. */
  failedStage?: OfficeExportStage;
  /** Per-document reasons for documents that did not settle. */
  issues?: OfficeDocumentIssue[];
};

function mapDocumentsOnlyErrorCode(errorCode: ExportErrorCode): {
  code: OfficeZvooveDocumentExportCode;
  nextAction: OfficeZvooveExportNextAction;
} {
  switch (errorCode) {
    case "export_not_available":
      return { code: "export_unavailable", nextAction: "manual_review" };
    case "applicant_not_exportable":
      // Documents-only claim requires workflow 'exported'.
      return { code: "not_exported", nextAction: "correct_data" };
    case "personalnummer_mismatch":
    case "personalnummer_mismatch_after_fallback":
    case "personalnummer_unverified":
    case "personalnummer_name_match_unconfirmed":
    case "zvoove_identity_reconciliation_required":
      return { code: "identity_reconciliation_required", nextAction: "manual_review" };
    case "zvoove_read_failed":
      return { code: "identity_unverified", nextAction: "retry_later" };
    case "zvoove_response_incompatible":
      return { code: "response_incompatible", nextAction: "manual_review" };
    default:
      return { code: "unexpected_error", nextAction: "manual_review" };
  }
}

/** Pure translation of the documents-only outcome to the Office-safe result. */
export function mapDocumentsOnlyOutcome(outcome: DocumentsOnlyExportOutcome): OfficeZvooveDocumentExportResult {
  const warning: OfficeZvooveExportWarning | undefined =
    "finalizeFailed" in outcome && outcome.finalizeFailed === true ? "finalization_uncertain" : undefined;
  const warningField = warning ? { warning } : {};

  switch (outcome.status) {
    case "concurrent_export":
      return { success: false, code: "concurrent_export", nextAction: "retry_later" };
    case "claim_denied":
    case "failed": {
      const { code, nextAction } = mapDocumentsOnlyErrorCode(outcome.errorCode);
      return { success: false, code, nextAction, failedStage: stageForErrorCode(outcome.errorCode), ...warningField };
    }
    case "completed":
      return {
        success: true,
        code: outcome.newlyExportedCount > 0 ? "documents_exported" : "no_documents_to_export",
        nextAction: "none",
        documentStates: outcome.documentStates,
        ...warningField,
      };
    case "incomplete":
      return {
        success: false,
        code: "documents_need_attention",
        nextAction: "manual_review",
        failedStage: "documents",
        issues: toOfficeIssues(outcome.documentIssues),
        documentStates: outcome.documentStates,
        ...warningField,
      };
  }
}

/**
 * Entry point for the "Neue Dokumente an zvoove übertragen" action.
 * officeUserId/officeBranch must be the server-verified caller's own
 * session values. Never re-exports profile fields.
 */
export async function requestZvooveDocumentExport(
  applicantId: string,
  officeUserId: string,
  officeBranch: Branch,
): Promise<OfficeZvooveDocumentExportResult> {
  if (!UUID_PATTERN.test(applicantId)) {
    return { success: false, code: "invalid_request", nextAction: "none" };
  }

  const outcome = await exportDocumentsForApplicant(applicantId, officeBranch, officeUserId);
  return mapDocumentsOnlyOutcome(outcome);
}

// ---------------------------------------------------------------------
// Reconciliation of one uncertain document ("Zvoove-Übertragung unklar").
// ---------------------------------------------------------------------

export const MIN_RECONCILIATION_NOTE_LENGTH = 5;
export const MAX_RECONCILIATION_NOTE_LENGTH = 800;

// Closed, Office-facing vocabulary — no raw error code, resource id/type,
// claim token or Zvoove identifier crosses this boundary.
export type OfficeDocumentReconciliationCode =
  | "adopted_existing"
  | "released"
  | "no_match_found"
  | "not_releasable"
  | "too_recent"
  | "unclear"
  | "not_reconcilable"
  | "concurrent_export"
  | "not_authorized"
  | "invalid_request"
  | "export_unavailable"
  | "not_exported"
  | "unexpected_error";

export type OfficeDocumentReconciliationResult = {
  success: boolean;
  code: OfficeDocumentReconciliationCode;
  /** The document's new export state, for the row — present only when the database settled it. */
  documentState?: DocumentExportStateEntry;
};

/** Pure translation of the recovery outcome to the Office-safe result. */
export function mapDocumentReconciliationOutcome(outcome: DocumentReconciliationOutcome): OfficeDocumentReconciliationResult {
  switch (outcome.status) {
    case "adopted_existing":
      return { success: true, code: "adopted_existing", documentState: { documentId: outcome.documentId, state: "exported" } };
    case "released":
      return { success: true, code: "released", documentState: { documentId: outcome.documentId, state: "failed" } };
    case "no_match_found":
      return { success: false, code: "no_match_found" };
    case "not_releasable":
      return { success: false, code: "not_releasable" };
    case "too_recent":
      return { success: false, code: "too_recent" };
    case "unclear":
      return { success: false, code: "unclear" };
    case "not_reconcilable":
      return { success: false, code: "not_reconcilable" };
    case "concurrent_export":
      return { success: false, code: "concurrent_export" };
    case "claim_denied":
      return {
        success: false,
        code: outcome.errorCode === "applicant_not_exportable" ? "not_exported" : "export_unavailable",
      };
    case "failed":
      return { success: false, code: outcome.errorCode === "document_reconciliation_incomplete" ? "unclear" : "unexpected_error" };
  }
}

/**
 * Entry point for "Mit zvoove abgleichen" (search only: finds and adopts a
 * file, never concludes absence). officeUserId/officeBranch must be the
 * server-verified caller's own session values; the note (why Office
 * reconciles) is mandatory and goes into the audit trail.
 */
export async function requestZvooveDocumentReconciliation(
  applicantId: string,
  documentId: string,
  note: string,
  officeUserId: string,
  officeBranch: Branch,
): Promise<OfficeDocumentReconciliationResult> {
  const trimmedNote = note.trim();
  if (
    !UUID_PATTERN.test(applicantId) ||
    !UUID_PATTERN.test(documentId) ||
    trimmedNote.length < MIN_RECONCILIATION_NOTE_LENGTH ||
    trimmedNote.length > MAX_RECONCILIATION_NOTE_LENGTH
  ) {
    return { success: false, code: "invalid_request" };
  }

  const outcome = await reconcileUncertainDocumentExport({
    applicantId,
    documentId,
    officeBranch,
    officeUserId,
    note: trimmedNote,
  });
  return mapDocumentReconciliationOutcome(outcome);
}

/**
 * Entry point for the attestation "Datei fehlt in zvoove — erneut
 * übertragen". The Office user must explicitly confirm (confirmedMissing)
 * that the file does not exist in Zvoove — having checked, or having got it
 * confirmed by someone with Zvoove access — and give a reason. The system
 * does not infer this itself. The minimum age, the branch, the claim and
 * the current target are enforced again inside the database.
 */
export async function requestZvooveDocumentAbsenceAttestation(
  applicantId: string,
  documentId: string,
  note: string,
  confirmedMissing: boolean,
  officeUserId: string,
  officeBranch: Branch,
): Promise<OfficeDocumentReconciliationResult> {
  const trimmedNote = note.trim();
  if (
    confirmedMissing !== true ||
    !UUID_PATTERN.test(applicantId) ||
    !UUID_PATTERN.test(documentId) ||
    trimmedNote.length < MIN_RECONCILIATION_NOTE_LENGTH ||
    trimmedNote.length > MAX_RECONCILIATION_NOTE_LENGTH
  ) {
    return { success: false, code: "invalid_request" };
  }

  const outcome = await attestDocumentAbsent({
    applicantId,
    documentId,
    officeBranch,
    officeUserId,
    note: trimmedNote,
  });
  return mapDocumentReconciliationOutcome(outcome);
}

// ---------------------------------------------------------------------
// The same two recoveries for the Einreichungsnachweis ("Zvoove-Übertragung unklar"). The result
// vocabulary and its mapping are the documents' own; `documentState.documentId` carries the receipt id.
// ---------------------------------------------------------------------

/** "Mit zvoove abgleichen" for the receipt (search only: finds and adopts a file, never concludes absence). */
export async function requestZvooveReceiptReconciliation(
  applicantId: string,
  note: string,
  officeUserId: string,
  officeBranch: Branch,
): Promise<OfficeDocumentReconciliationResult> {
  const trimmedNote = note.trim();
  if (
    !UUID_PATTERN.test(applicantId) ||
    trimmedNote.length < MIN_RECONCILIATION_NOTE_LENGTH ||
    trimmedNote.length > MAX_RECONCILIATION_NOTE_LENGTH
  ) {
    return { success: false, code: "invalid_request" };
  }
  return mapDocumentReconciliationOutcome(
    await reconcileUncertainReceiptExport({ applicantId, officeBranch, officeUserId, note: trimmedNote }),
  );
}

/** "Datei fehlt in zvoove" for the receipt: an explicit, recorded Office attestation (see the document twin). */
export async function requestZvooveReceiptAbsenceAttestation(
  applicantId: string,
  note: string,
  confirmedMissing: boolean,
  officeUserId: string,
  officeBranch: Branch,
): Promise<OfficeDocumentReconciliationResult> {
  const trimmedNote = note.trim();
  if (
    confirmedMissing !== true ||
    !UUID_PATTERN.test(applicantId) ||
    trimmedNote.length < MIN_RECONCILIATION_NOTE_LENGTH ||
    trimmedNote.length > MAX_RECONCILIATION_NOTE_LENGTH
  ) {
    return { success: false, code: "invalid_request" };
  }
  return mapDocumentReconciliationOutcome(
    await attestReceiptAbsent({ applicantId, officeBranch, officeUserId, note: trimmedNote }),
  );
}
