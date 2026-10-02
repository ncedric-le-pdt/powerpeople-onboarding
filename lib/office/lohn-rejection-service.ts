import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Document versions of one applicant that Lohn rejected after Office had
 * verified (and exported) them, keyed by document id with Lohn's reason.
 * Display only: it never gates anything in Office. A load failure
 * degrades to "none" (logged), like the other secondary indicators on the
 * applicant page. Call only for an applicant the caller's branch has
 * already been authorized for (the detail page loads the applicant first).
 */
export async function listLohnRejectedDocuments(applicantId: string): Promise<Record<string, string>> {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("lohn_document_checks")
    .select("applicant_document_id, rejection_reason")
    .eq("applicant_id", applicantId)
    .eq("decision", "rejected");

  if (error) {
    console.error("Failed to list lohn document rejections", { code: error.code ?? "UNKNOWN" });
    return {};
  }

  const result: Record<string, string> = {};
  for (const row of (data ?? []) as { applicant_document_id: string; rejection_reason: string | null }[]) {
    result[row.applicant_document_id] = row.rejection_reason ?? "";
  }
  return result;
}
