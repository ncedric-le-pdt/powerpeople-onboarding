import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Branch } from "@/lib/data/branches";
import { generateSubmissionReceipt, loadVerifiedReceiptBytes } from "@/lib/receipt/receipt-service";
import {
  mapReceiptRow,
  receiptFilename,
  toStoredRef,
  type ReceiptRow,
  type SubmissionReceiptView,
} from "@/lib/receipt/receipt-view";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const GENERIC_ERROR_MESSAGE = "Die Aktion konnte nicht durchgeführt werden. Bitte versuchen Sie es erneut.";

export type OfficeReceiptRead = { view: SubmissionReceiptView; row: ReceiptRow } | null;

/**
 * Branch-checked read (office_get_submission_receipt, SECURITY DEFINER, service_role only). Returns
 * null for a wrong-branch / unknown applicant and for any failure (code logged): the Dokumente
 * section stays usable without the receipt row instead of failing the whole page.
 */
export async function readOfficeReceiptRow(applicantId: string, officeBranch: Branch): Promise<OfficeReceiptRead> {
  if (!UUID_PATTERN.test(applicantId)) return null;
  const { data, error } = await createAdminClient().rpc("office_get_submission_receipt", {
    p_applicant_id: applicantId,
    p_office_branch: officeBranch,
  });
  if (error) {
    if (error.code !== "P0002") {
      console.error("Failed to load office submission receipt", { code: error.code ?? "UNKNOWN" });
    }
    return null;
  }
  const row = ((data ?? []) as ReceiptRow[])[0];
  const view = row ? mapReceiptRow(row) : null;
  return row && view ? { view, row } : null;
}

export async function getOfficeSubmissionReceipt(
  applicantId: string,
  officeBranch: Branch,
): Promise<SubmissionReceiptView | null> {
  return (await readOfficeReceiptRow(applicantId, officeBranch))?.view ?? null;
}

export type OfficeReceiptDownloadResult =
  | { status: "ok"; bytes: Buffer; filename: string }
  | { status: "not_found" | "not_ready" | "unavailable" };

/** Verified bytes of the stored PDF for an Office user of the applicant's branch. */
export async function getOfficeReceiptDownload(
  applicantId: string,
  officeBranch: Branch,
): Promise<OfficeReceiptDownloadResult> {
  const read = await readOfficeReceiptRow(applicantId, officeBranch);
  if (!read) return { status: "not_found" };
  const ref = toStoredRef(applicantId, read.row);
  if (!ref) return { status: "not_ready" };
  const verified = await loadVerifiedReceiptBytes(ref);
  if (!verified.ok) return { status: "unavailable" };
  return { status: "ok", bytes: verified.bytes, filename: receiptFilename(ref.submittedAt) };
}

export type OfficeReceiptRetryResult =
  | { success: true; state: SubmissionReceiptView["state"] }
  | { success: false; error: string };

const RETRY_MESSAGES = {
  in_progress: "Der Einreichungsnachweis wird gerade erstellt. Bitte laden Sie die Seite in einem Moment neu.",
  not_retryable: "Für diese:n Bewerber:in kann kein Einreichungsnachweis erstellt werden.",
  failed: "Der Einreichungsnachweis konnte nicht erstellt werden. Bitte versuchen Sie es später erneut.",
} as const;

/**
 * Recovery action for a pending, failed or interrupted receipt. Authorization is the branch-checked
 * read; generation itself is the same lease-fenced, idempotent routine the automatic path uses, so
 * a double click, a concurrent automatic attempt or an already finalized receipt can never create
 * a second one.
 */
export async function retryOfficeReceiptGeneration(
  applicantId: string,
  officeBranch: Branch,
): Promise<OfficeReceiptRetryResult> {
  const read = await readOfficeReceiptRow(applicantId, officeBranch);
  if (!read) return { success: false, error: GENERIC_ERROR_MESSAGE };

  const { state, leaseExpired } = read.view;
  if (state === "finalized") return { success: true, state };
  if (state === "not_available") return { success: false, error: RETRY_MESSAGES.not_retryable };
  if (state === "generating" && !leaseExpired) return { success: false, error: RETRY_MESSAGES.in_progress };

  const result = await generateSubmissionReceipt(applicantId, { manual: true });
  switch (result.status) {
    case "finalized":
    case "already_finalized":
      return { success: true, state: "finalized" };
    case "in_progress":
      return { success: false, error: RETRY_MESSAGES.in_progress };
    case "no_submission":
    case "historical_not_authorized":
      return { success: false, error: RETRY_MESSAGES.not_retryable };
    default:
      return { success: false, error: RETRY_MESSAGES.failed };
  }
}

export type OfficeHistoricalReceiptAuthorizationResult = { success: true } | { success: false; error: string };

/**
 * The separate, recorded decision that allows generating a receipt for ONE historical submission
 * (created before automatic generation went live). The database checks that the user is an Office
 * user of the applicant's branch, requires a reason, and records who/why/when. Nothing is generated
 * here: afterwards the receipt shows as pending and is created by the normal paths.
 */
export async function authorizeHistoricalReceiptGeneration(
  applicantId: string,
  officeUserId: string,
  reason: string,
  officeBranch: Branch,
): Promise<OfficeHistoricalReceiptAuthorizationResult> {
  if (!UUID_PATTERN.test(applicantId) || !UUID_PATTERN.test(officeUserId)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }
  const { error } = await createAdminClient().rpc("authorize_historical_receipt_generation", {
    p_applicant_id: applicantId,
    p_authorized_by: officeUserId,
    p_reason: reason,
    p_office_branch: officeBranch,
  });
  if (error) {
    console.error("Failed to authorize historical receipt generation", { code: error.code ?? "UNKNOWN" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }
  return { success: true };
}
