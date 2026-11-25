import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Whether the retention handoff is switched on (applicant_lifecycle_settings.retention_handoff_enabled). Read
 * only to decide what the archive tables show; it never changes the flag. Fails closed: when the setting cannot
 * be read it counts as off, so the technical handoff column stays hidden. Only a fixed code is logged.
 */
export async function isRetentionHandoffEnabled(): Promise<boolean> {
  const { data, error } = await createAdminClient()
    .from("applicant_lifecycle_settings")
    .select("value")
    .eq("key", "retention_handoff_enabled")
    .maybeSingle();
  if (error) {
    console.error("Failed to read retention handoff setting", { code: error.code ?? "UNKNOWN" });
    return false;
  }
  return data?.value === "true";
}
