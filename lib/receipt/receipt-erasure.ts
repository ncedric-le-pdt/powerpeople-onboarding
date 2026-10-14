import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { RECEIPT_BUCKET } from "./receipt-service";

// Safe integration point for erasing a whole applicant (no application screen does this today; any
// erasure is a deliberate, reviewed procedure subject to legal retention - no retention period is
// decided here). The procedure removes the applicant's private storage objects FIRST and only then
// asks the database to delete the applicant, and the database refuses while any such object remains.
// Consequences:
//   - a storage failure aborts before anything is deleted from the database (nothing half-erased);
//   - a successful erasure leaves no orphaned receipt (or document) object;
//   - receipt immutability is unchanged: the receipt row still disappears only through the guarded
//     cascade of deleting the applicant, and export evidence referencing it still blocks deletion.
// Callable only with the service role (server code); it is not wired to any route or action.

const DOCUMENT_BUCKET = "applicant-documents";

export type EraseApplicantResult =
  | { status: "erased" }
  | { status: "not_found" }
  /** A storage removal failed: nothing was deleted from the database. */
  | { status: "storage_cleanup_failed" }
  /** An object (re)appeared between cleanup and deletion (e.g. a generation in flight): retry. */
  | { status: "storage_not_clean" }
  /** Durable Zvoove export evidence references the applicant's documents/receipt: a retention decision. */
  | { status: "blocked_by_export_evidence" }
  | { status: "failed" };

async function removeFolder(applicantId: string): Promise<boolean> {
  const bucket = createAdminClient().storage.from(RECEIPT_BUCKET);
  const { data, error } = await bucket.list(applicantId, { limit: 1000 });
  if (error) return false;
  const paths = (data ?? []).map((object) => `${applicantId}/${object.name}`);
  if (paths.length === 0) return true;
  const { error: removeError } = await bucket.remove(paths);
  return !removeError;
}

async function removeDocuments(applicantId: string): Promise<boolean> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.from("applicant_documents").select("storage_path").eq("applicant_id", applicantId);
  if (error) return false;
  const paths = (data ?? []).map((row: { storage_path: string }) => row.storage_path).filter(Boolean);
  if (paths.length === 0) return true;
  const { error: removeError } = await supabase.storage.from(DOCUMENT_BUCKET).remove(paths);
  return !removeError;
}

/** Durable Zvoove export evidence naming this applicant's documents or receipt (checked BEFORE anything is removed). */
async function hasExportEvidence(applicantId: string): Promise<boolean | "error"> {
  const supabase = createAdminClient();
  const [receipts, documents] = await Promise.all([
    supabase.from("submission_receipts").select("id").eq("applicant_id", applicantId),
    supabase.from("applicant_documents").select("id").eq("applicant_id", applicantId),
  ]);
  if (receipts.error || documents.error) return "error";
  const receiptIds = (receipts.data ?? []).map((row: { id: string }) => row.id);
  const documentIds = (documents.data ?? []).map((row: { id: string }) => row.id);
  for (const [column, ids] of [
    ["submission_receipt_id", receiptIds],
    ["applicant_document_id", documentIds],
  ] as const) {
    if (ids.length === 0) continue;
    const { data, error } = await supabase.from("applicant_zvoove_document_exports").select("id").in(column, ids).limit(1);
    if (error) return "error";
    if ((data ?? []).length > 0) return true;
  }
  return false;
}

export async function eraseApplicantWithStorage(applicantId: string): Promise<EraseApplicantResult> {
  try {
    const evidence = await hasExportEvidence(applicantId);
    if (evidence === "error") return { status: "failed" };
    if (evidence) return { status: "blocked_by_export_evidence" };
    if (!(await removeFolder(applicantId)) || !(await removeDocuments(applicantId))) {
      console.error("applicant_erasure_storage_cleanup_failed");
      return { status: "storage_cleanup_failed" };
    }
    const { error } = await createAdminClient().rpc("delete_applicant_after_storage_cleanup", {
      p_applicant_id: applicantId,
    });
    if (!error) return { status: "erased" };
    console.error("applicant_erasure_failed", { code: error.code ?? "UNKNOWN" });
    if (error.code === "P0002") return { status: "not_found" };
    if (error.code === "P0003") return { status: "storage_not_clean" };
    if (error.code === "23503") return { status: "blocked_by_export_evidence" };
    return { status: "failed" };
  } catch {
    return { status: "failed" };
  }
}
