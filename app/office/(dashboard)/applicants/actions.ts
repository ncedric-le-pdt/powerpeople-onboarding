"use server";

import { verifyOfficeSession } from "@/lib/office/session";
import { listOfficeApplicants, type OfficeApplicantListItem } from "@/lib/office/applicants-list-service";
import {
  MAX_ZVOOVE_BATCH_SIZE,
  requestZvooveBatchExport,
  type OfficeZvooveBatchExportResult,
} from "@/lib/office/zvoove-export-service";

const NOT_AUTHORIZED_ERROR_MESSAGE = "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.";
const GENERIC_ERROR_MESSAGE = "Die Suche konnte nicht durchgeführt werden. Bitte versuchen Sie es erneut.";

/** Small enough to read at a glance while typing, per the ticket's own "5–8 useful matches" cap. */
const SUGGESTIONS_PAGE_SIZE = 8;

export type ApplicantSearchSuggestionsActionResult =
  | { success: true; items: OfficeApplicantListItem[] }
  | { success: false; error: string };

/**
 * Backs the live search-suggestions dropdown on /office/applicants
 * (components/office/applicant-search-autocomplete.tsx). Deliberately
 * calls the exact same listOfficeApplicants() the list page itself
 * uses — same office_list_applicants RPC, same improved search
 * predicate (name/email/id/phone) — rather than a second, parallel
 * search path. No filters (status/currentStatus/workflowStatus) are
 * applied here: a suggestion always resolves by navigating straight to
 * the applicant's detail page, so the list page's own active filters
 * are irrelevant to it.
 *
 * An empty/whitespace-only query short-circuits to an empty result
 * without ever reaching the RPC — the dropdown itself never calls this
 * action for an empty query either, this is defense in depth.
 */
export async function searchApplicantSuggestionsAction(
  query: string,
): Promise<ApplicantSearchSuggestionsActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  const trimmed = query.trim();
  if (!trimmed) {
    return { success: true, items: [] };
  }

  try {
    const result = await listOfficeApplicants(session.branch, {
      search: trimmed,
      page: 1,
      pageSize: SUGGESTIONS_PAGE_SIZE,
    });
    return { success: true, items: result.items };
  } catch {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }
}

/**
 * The "Exportbereit" bulk "An zvoove übertragen" action on
 * /office/applicants. Accepts only applicant ids — officeUserId and
 * officeBranch always come from the verified session, never from the
 * browser. The ids themselves are untrusted: this only checks the
 * payload's shape; requestZvooveBatchExport hands each one to the
 * existing single-applicant export path, whose claim RPC re-checks
 * branch and export_ready eligibility per applicant.
 *
 * verifyOfficeSession() is not wrapped in try/catch, matching
 * exportApplicantToZvooveAction: an infrastructure failure propagates
 * rather than being misreported as "not authorized".
 */
export async function exportApplicantsToZvooveAction(applicantIds: unknown): Promise<OfficeZvooveBatchExportResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { status: "rejected", code: "not_authorized" };
  }

  if (
    !Array.isArray(applicantIds) ||
    applicantIds.length === 0 ||
    applicantIds.length > MAX_ZVOOVE_BATCH_SIZE ||
    !applicantIds.every((id): id is string => typeof id === "string")
  ) {
    return { status: "rejected", code: "invalid_request" };
  }

  return requestZvooveBatchExport(applicantIds, session.userId, session.branch);
}
