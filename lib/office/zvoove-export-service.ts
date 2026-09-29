import "server-only";
import { exportApplicantToZvoove } from "@/lib/zvoove/outbound/export-service";
import type { ExportErrorCode, ExportOutcome } from "@/lib/zvoove/outbound/errors";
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
  | "required_documents_pending"
  | "data_invalid"
  | "identity_reconciliation_required"
  | "write_uncertain"
  | "write_unconfirmed"
  | "verification_failed"
  | "document_transfer_incomplete"
  | "social_insurance_manual_review"
  | "unexpected_error";

export type OfficeZvooveExportWarning = "finalization_uncertain";

export type OfficeZvooveExportNextAction = "none" | "retry_later" | "correct_data" | "manual_review";

export type OfficeZvooveExportResult = {
  success: boolean;
  code: OfficeZvooveExportCode;
  nextAction: OfficeZvooveExportNextAction;
  warning?: OfficeZvooveExportWarning;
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
    case "required_documents_not_verified":
      // Ticket T11 — a hard DB-level precondition (zvoove_export_acquire_claim's
      // own required-document gate), not a Zvoove-side failure at all.
      // "correct_data" here means "go verify the outstanding required
      // document(s)", exactly the same actionable meaning it already has
      // for applicant_not_exportable above.
      return { code: "required_documents_pending", nextAction: "correct_data" };
    case "zvoove_identity_reconciliation_required":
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
    case "zvoove_social_insurance_update_blocked":
      // Ticket P1-A3: nothing wrong with the applicant's data — Zvoove
      // holds insurance entries a social-insurance PUT could replace, so
      // the number has to be entered in Zvoove by hand. A retry then
      // finds it already current.
      return { code: "social_insurance_manual_review", nextAction: "manual_review" };
    case "zvoove_read_failed":
    case "zvoove_link_reconciliation_failed":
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
    return { success: false, code, nextAction, ...warningField };
  }

  if (outcome.status === "success") {
    return { success: true, code: "exported", nextAction: "none", ...warningField };
  }

  if (outcome.status === "already_current") {
    return { success: true, code: "already_current", nextAction: "none", ...warningField };
  }

  if (outcome.status === "partial_success") {
    // Ticket T11: the structured data transferred (or was already
    // current), but at least one eligible document did not — including,
    // possibly, one now sitting at reconciliation_required. Never
    // "success": the workflow deliberately did not move to 'exported'
    // (zvoove_export_finalize_attempt's own gate). Office's own
    // per-document detail (which document, which of failed/
    // reconciliation_required) is intentionally NOT surfaced through
    // this closed vocabulary — outcome.documentIssues carries only
    // document TYPE + a two-value outcome, safe to log server-side, but
    // this boundary stays as narrow as every other OfficeZvooveExportCode.
    return { success: false, code: "document_transfer_incomplete", nextAction: "manual_review", ...warningField };
  }

  // outcome.status === "verification_failed": PUT + verification GET
  // both completed, but the intended values did not match. A write
  // definitely happened; manual review is required before any retry.
  return { success: false, code: "verification_failed", nextAction: "manual_review", ...warningField };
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
