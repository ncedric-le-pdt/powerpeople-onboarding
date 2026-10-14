import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Branch } from "@/lib/data/branches";

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";
const NOT_FOUND_MESSAGE = "Dieses Dokument wurde nicht gefunden.";

/**
 * Requirement ids Office marked "Nicht erforderlich" for this applicant, or
 * null when they could not be loaded. Callers deciding whether to send a
 * reminder must treat null as "unknown, do not send".
 */
export async function listNotRequiredRequirementIds(applicantId: string): Promise<Set<string> | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("applicant_document_requirement_waivers")
    .select("requirement_id")
    .eq("applicant_id", applicantId);

  if (error) {
    console.error("Failed to load not-required document requirements", { code: error.code ?? "UNKNOWN" });
    return null;
  }
  return new Set((data ?? []).map((row: { requirement_id: string }) => row.requirement_id));
}

export type MarkDocumentNotRequiredResult = { success: true } | { success: false; error: string };

/**
 * officeUserId/officeBranch must be the server-verified session's values.
 * The RPC re-checks branch ownership of the applicant and that the
 * requirement belongs to it; it never touches the requirement or any
 * uploaded document.
 */
export async function markDocumentNotRequired(
  applicantId: string,
  requirementId: string,
  officeUserId: string,
  officeBranch: Branch,
): Promise<MarkDocumentNotRequiredResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_set_document_not_required", {
    p_applicant_id: applicantId,
    p_requirement_id: requirementId,
    p_office_user_id: officeUserId,
    p_office_branch: officeBranch,
  });

  if (error) {
    if (error.code === "P0002") {
      return { success: false, error: NOT_FOUND_MESSAGE };
    }
    console.error("Failed to mark document as not required", { code: error.code ?? "UNKNOWN" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const outcome = (data as { outcome: string }[] | null)?.[0]?.outcome;
  if (outcome !== "marked" && outcome !== "already_marked") {
    console.error("Failed to mark document as not required", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }
  return { success: true };
}
