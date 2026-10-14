import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Activates automatic receipt generation on the isolated test database (the production cutover step).
 * Idempotent; the first activation wins. Call BEFORE creating the submissions a test expects to be
 * automatically eligible.
 */
export async function ensureReceiptRolloutActive(client: SupabaseClient): Promise<void> {
  const { error } = await client.rpc("activate_receipt_rollout");
  if (error) throw new Error(`activate_receipt_rollout failed: ${error.message}`);
}
