import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Branch } from "@/lib/data/branches";

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";
const NOT_FOUND_MESSAGE = "Dieses Dokument wurde nicht gefunden.";
const NOT_OUTSTANDING_MESSAGE = "Für dieses Dokument ist keine Nachreichung mehr offen.";

/**
 * Requirement ids whose Nachreichung Office closed by hand ("Erledigt") and
 * that no later request or rejection has re-opened, or null when they could
 * not be loaded. Callers deciding whether to send a reminder must treat null
 * as "unknown, do not send".
 */
export async function listManuallyClosedRequirementIds(applicantId: string): Promise<Set<string> | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("applicant_manually_closed_requirement_ids", {
    p_applicant_id: applicantId,
  });

  if (error) {
    console.error("Failed to load manually completed document requirements", { code: error.code ?? "UNKNOWN" });
    return null;
  }
  return new Set(((data ?? []) as { requirement_id: string }[]).map((row) => row.requirement_id));
}

export type CompleteDocumentRequirementResult = { success: true } | { success: false; error: string };

/**
 * officeUserId/officeBranch must be the server-verified session's values.
 * The RPC re-checks branch ownership and that the requirement belongs to the
 * applicant and is still an outstanding Nachreichung. It records who/when; it
 * creates no document and touches no reminder or communication record.
 * Repeating the call is a no-op success.
 */
export async function completeDocumentRequirement(
  applicantId: string,
  requirementId: string,
  officeUserId: string,
  officeBranch: Branch,
): Promise<CompleteDocumentRequirementResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_complete_document_requirement", {
    p_applicant_id: applicantId,
    p_requirement_id: requirementId,
    p_office_user_id: officeUserId,
    p_office_branch: officeBranch,
  });

  if (error) {
    if (error.code === "P0002") {
      return { success: false, error: NOT_FOUND_MESSAGE };
    }
    if (error.code === "P0003") {
      return { success: false, error: NOT_OUTSTANDING_MESSAGE };
    }
    console.error("Failed to complete document requirement", { code: error.code ?? "UNKNOWN" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const outcome = (data as { outcome: string }[] | null)?.[0]?.outcome;
  if (outcome !== "completed" && outcome !== "already_completed") {
    console.error("Failed to complete document requirement", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }
  return { success: true };
}
