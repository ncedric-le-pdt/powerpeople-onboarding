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
  const { data, error } = await supabase.rpc("office_not_attended_states", { p_applicant_ids: ids });
  if (error) {
    console.error("Failed to load not-attended state", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to load not-attended state");
  }
  const rows = (data ?? []) as { applicant_id: string; started: boolean; suppressed: boolean }[];
  const suppressed = new Set(rows.filter((r) => r.suppressed).map((r) => r.applicant_id));
  const startedIds = new Set(rows.filter((r) => r.started).map((r) => r.applicant_id));

  for (const [id, status] of statuses) {
    const inProgress = status === "in_progress";
    result.set(id, {
      notAttended: inProgress && suppressed.has(id),
      canMarkNotAttended: inProgress && startedIds.has(id) && !suppressed.has(id),
    });
  }
  return result;
}
