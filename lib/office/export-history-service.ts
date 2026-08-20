import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

export type OfficeExportHistoryEntry = {
  exportId: string;
  generatedAt: string;
  generatedFilename: string;
  exportVersion: number;
  /** null when the office user account no longer resolves to a name (e.g. deleted auth.users row) — never a raw id. */
  generatedByName: string | null;
};

type OfficeGetApplicantExportHistoryRpcRow = {
  export_id: string;
  generated_at: string;
  generated_filename: string;
  export_version: number;
  generated_by_name: string | null;
};

const GENERIC_ERROR_MESSAGE = "Failed to load office applicant export history";

/**
 * Loads the full export history for one applicant via
 * office_get_applicant_export_history (SECURITY DEFINER,
 * service_role-only), newest first — the RPC itself owns the ordering
 * and the generated_by -> office_users.full_name resolution, so this
 * function never sees a raw office user id to accidentally leak.
 * Mirrors getOfficeApplicantWorkflowHistory's posture exactly: any RPC
 * error throws a generic Error for the existing app/office/error.tsx
 * boundary, never a silently empty array.
 */
export async function getOfficeApplicantExportHistory(applicantId: string): Promise<OfficeExportHistoryEntry[]> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_applicant_export_history", {
    p_applicant_id: applicantId,
  });

  if (error) {
    console.error("Failed to load office applicant export history", { code: error.code ?? "UNKNOWN" });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  const rows = (data ?? []) as OfficeGetApplicantExportHistoryRpcRow[];
  return rows.map((row) => ({
    exportId: row.export_id,
    generatedAt: row.generated_at,
    generatedFilename: row.generated_filename,
    exportVersion: row.export_version,
    generatedByName: row.generated_by_name,
  }));
}
