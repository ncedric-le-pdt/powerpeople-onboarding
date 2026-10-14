import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { loadVerifiedReceiptBytes } from "@/lib/receipt/receipt-service";
import {
  mapReceiptRow,
  receiptFilename,
  toStoredRef,
  type ReceiptRow,
  type SubmissionReceiptView,
} from "@/lib/receipt/receipt-view";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type LohnReceiptRead = { view: SubmissionReceiptView; row: ReceiptRow } | null;

/**
 * lohn_get_submission_receipt authorizes exactly like lohn_get_applicant_review: the caller must be
 * a Lohn user and the applicant a work item of that user's branch (workflow status 'exported').
 * Everything else - another branch, not yet exported, no such applicant - is the same "not found".
 * Read-only: Lohn has no receipt mutation of any kind.
 */
async function readLohnReceiptRow(lohnUserId: string, applicantId: string): Promise<LohnReceiptRead> {
  if (!UUID_PATTERN.test(applicantId) || !UUID_PATTERN.test(lohnUserId)) return null;
  const { data, error } = await createAdminClient().rpc("lohn_get_submission_receipt", {
    p_lohn_user_id: lohnUserId,
    p_applicant_id: applicantId,
  });
  if (error) {
    if (error.code !== "P0002" && error.code !== "42501") {
      console.error("Failed to load lohn submission receipt", { code: error.code ?? "UNKNOWN" });
    }
    return null;
  }
  const row = ((data ?? []) as ReceiptRow[])[0];
  const view = row ? mapReceiptRow(row) : null;
  return row && view ? { view, row } : null;
}

export async function getLohnSubmissionReceipt(
  lohnUserId: string,
  applicantId: string,
): Promise<SubmissionReceiptView | null> {
  return (await readLohnReceiptRow(lohnUserId, applicantId))?.view ?? null;
}

export type LohnReceiptDownloadResult =
  | { status: "ok"; bytes: Buffer; filename: string }
  | { status: "not_found" | "not_ready" | "unavailable" };

export async function getLohnReceiptDownload(
  lohnUserId: string,
  applicantId: string,
): Promise<LohnReceiptDownloadResult> {
  const read = await readLohnReceiptRow(lohnUserId, applicantId);
  if (!read) return { status: "not_found" };
  const ref = toStoredRef(applicantId, read.row);
  if (!ref) return { status: "not_ready" };
  const verified = await loadVerifiedReceiptBytes(ref);
  if (!verified.ok) return { status: "unavailable" };
  return { status: "ok", bytes: verified.bytes, filename: receiptFilename(ref.submittedAt) };
}
