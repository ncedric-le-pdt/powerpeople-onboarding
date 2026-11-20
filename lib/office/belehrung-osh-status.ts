import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { deriveOshDisplayStatus, type OshDisplayStatus } from "./belehrung-osh-status-labels";

export type OfficeOshTrainingStatus = {
  training: "sicherheit" | "folgebelehrung";
  status: OshDisplayStatus;
  validFrom: string | null;
  validTo: string | null;
};

/**
 * zvoove OSH export state per training for one applicant. Call only after the page has already passed
 * the branch-scoped Belehrungen checks (getOfficeBelehrungEmployee). Empty = no submission yet.
 * `null` = the status could not be loaded: callers must show an error state, never "nothing transferred".
 */
export async function getOfficeBelehrungOshStatus(applicantId: string): Promise<OfficeOshTrainingStatus[] | null> {
  const supabase = createAdminClient();
  const [exportsResult, linkResult] = await Promise.all([
    supabase
      .from("belehrung_osh_exports")
      .select("training, status, valid_from, valid_to, created_at")
      .eq("applicant_id", applicantId)
      .order("created_at", { ascending: false }),
    supabase.from("zvoove_links").select("resource_type").eq("applicant_id", applicantId).maybeSingle(),
  ]);
  if (exportsResult.error || linkResult.error) {
    console.error("Failed to load Belehrungen OSH status", {
      code: exportsResult.error?.code ?? linkResult.error?.code ?? "UNKNOWN",
    });
    return null;
  }
  const resourceType = (linkResult.data?.resource_type ?? null) as "candidate" | "employee" | null;
  // Latest submission's row per training (rows are newest first).
  const seen = new Set<string>();
  const result: OfficeOshTrainingStatus[] = [];
  for (const row of exportsResult.data ?? []) {
    if (seen.has(row.training)) continue;
    seen.add(row.training);
    result.push({
      training: row.training as OfficeOshTrainingStatus["training"],
      status: deriveOshDisplayStatus(row.status as Parameters<typeof deriveOshDisplayStatus>[0], resourceType),
      validFrom: row.valid_from,
      validTo: row.valid_to,
    });
  }
  return result.sort((a, b) => (a.training === b.training ? 0 : a.training === "sicherheit" ? -1 : 1));
}
