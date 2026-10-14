import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

export type NotAttendedState = {
  /** Office marked this (never submitted) applicant "Nicht angetreten". */
  notAttended: boolean;
  /** Started onboarding, not submitted, not yet marked: Office may mark "Nicht angetreten". */
  canMarkNotAttended: boolean;
};

/**
 * Single source for the "Nicht angetreten" state shown in the applicant list
 * and on the detail page. `statuses` maps applicant id -> applicants.status.
 * Throws on a failed lookup (never "nobody is marked").
 */
export async function loadNotAttendedStates(
  statuses: Map<string, string>,
): Promise<Map<string, NotAttendedState>> {
  const result = new Map<string, NotAttendedState>();
  const ids = [...statuses.keys()];
  if (ids.length === 0) return result;

  const supabase = createAdminClient();
  const [suppressions, started] = await Promise.all([
    supabase.from("applicant_onboarding_suppressions").select("applicant_id").in("applicant_id", ids),
    supabase.from("applicants").select("id").in("id", ids).not("first_activity_at", "is", null),
  ]);
  if (suppressions.error || started.error) {
    console.error("Failed to load not-attended state", { code: suppressions.error?.code ?? started.error?.code ?? "UNKNOWN" });
    throw new Error("Failed to load not-attended state");
  }
  const suppressed = new Set((suppressions.data ?? []).map((r: { applicant_id: string }) => r.applicant_id));
  const startedIds = new Set((started.data ?? []).map((r: { id: string }) => r.id));

  for (const [id, status] of statuses) {
    const inProgress = status === "in_progress";
    result.set(id, {
      notAttended: inProgress && suppressed.has(id),
      canMarkNotAttended: inProgress && startedIds.has(id) && !suppressed.has(id),
    });
  }
  return result;
}
