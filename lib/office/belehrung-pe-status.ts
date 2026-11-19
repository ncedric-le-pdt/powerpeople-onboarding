import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { derivePeDisplayStatus, type PeDisplayStatus, type PeLedgerStatus } from "./belehrung-pe-status-labels";

export type OfficePeStatus = {
  status: PeDisplayStatus;
  exportedAt: string | null;
};

/**
 * zvoove Personalakte upload state of the applicant's latest Belehrungsnachweis. Call only after the page has
 * already passed the branch-scoped Belehrungen checks (getOfficeBelehrungEmployee). null = the status could not
 * be loaded (the page then shows nothing rather than a wrong state).
 */
export async function getOfficeBelehrungPeStatus(applicantId: string): Promise<OfficePeStatus | null> {
  const supabase = createAdminClient();
  const [exportResult, linkResult] = await Promise.all([
    supabase
      .from("belehrung_pe_exports")
      .select("status, block_reason, exported_at")
      .eq("applicant_id", applicantId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabase.from("zvoove_links").select("resource_type").eq("applicant_id", applicantId).maybeSingle(),
  ]);
  if (exportResult.error || linkResult.error) {
    console.error("Failed to load Belehrungen PE status", { code: exportResult.error?.code ?? linkResult.error?.code ?? "UNKNOWN" });
    return null;
  }
  const row = exportResult.data;
  const resourceType = (linkResult.data?.resource_type ?? null) as "candidate" | "employee" | null;
  return {
    status: derivePeDisplayStatus((row?.status ?? null) as PeLedgerStatus | null, row?.block_reason ?? null, resourceType),
    exportedAt: row?.exported_at ?? null,
  };
}
