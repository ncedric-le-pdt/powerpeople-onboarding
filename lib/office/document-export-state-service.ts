import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Branch } from "@/lib/data/branches";
import type { DocumentExportState, DocumentExportStates } from "@/lib/office/document-export-state";

const EXPORT_STATES = new Set<string>(["not_exported", "exported", "failed", "reconciliation_required"]);

/**
 * Per-document Zvoove export state for one applicant, from
 * office_get_document_export_states (branch-checked, SECURITY DEFINER,
 * service_role only). Built only from existing per-document export
 * evidence — nothing is inferred from the workflow, ZIP downloads or
 * applicant-level attempts.
 *
 * Returns null on any failure (logged with the error code only): the
 * document list must stay usable for review when this read fails, and
 * the UI then shows no Zvoove state and offers no transfer action.
 */
export async function getOfficeDocumentExportStates(
  applicantId: string,
  officeBranch: Branch,
): Promise<DocumentExportStates | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_document_export_states", {
    p_applicant_id: applicantId,
    p_office_branch: officeBranch,
  });

  if (error) {
    console.error("Failed to load office document export states", { code: error.code ?? "UNKNOWN" });
    return null;
  }

  const rows = (data ?? []) as { document_id: string; export_state: string; target_resource_type: string | null }[];
  const states: Record<string, DocumentExportState> = {};
  let resourceType: "candidate" | "employee" | null = null;

  for (const row of rows) {
    if (!EXPORT_STATES.has(row.export_state)) {
      console.error("Failed to load office document export states", { code: "UNEXPECTED_RESPONSE_SHAPE" });
      return null;
    }
    states[row.document_id] = row.export_state as DocumentExportState;
    if (row.target_resource_type === "candidate" || row.target_resource_type === "employee") {
      resourceType = row.target_resource_type;
    }
  }

  return { resourceType, states };
}
