import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

export type ReconcileZvooveInvitationsResult =
  | { success: true; createdCount: number }
  | { success: false };

/**
 * Idempotent T5 -> T6 handoff. Calls zvoove_invitation_reconcile, which
 * derives eligibility exclusively from zvoove_inbound_candidates.status
 * = 'imported' AND applicant_id IS NOT NULL — T5's own explicit,
 * atomically-written workflow state, never inferred from
 * applicants.resume_token_id/resume_token_hash. Safe to call on every
 * worker pass, any number of times: a candidate that already has a
 * lifecycle row is silently skipped (ON CONFLICT DO NOTHING inside the
 * RPC), so calling this twice in a row — or twice concurrently — is
 * harmless.
 */
export async function reconcileZvooveInvitations(): Promise<ReconcileZvooveInvitationsResult> {
  const supabase = createAdminClient();

  const { data, error } = await supabase.rpc("zvoove_invitation_reconcile");

  if (error) {
    console.error("zvoove_invitation_reconcile_failed", { code: error.code ?? "UNKNOWN" });
    return { success: false };
  }

  return { success: true, createdCount: (data as { id: string }[] | null)?.length ?? 0 };
}
