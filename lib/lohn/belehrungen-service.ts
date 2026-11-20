import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { loadMonitorView } from "@/lib/belehrungen/dashboard-load";
import {
  mapClassicList,
  mapInvitationList,
  mapOshProblemList,
  mapSummaryRows,
  mapWaitingList,
} from "@/lib/belehrungen/dashboard-mapping";
import {
  BELEHRUNGEN_PAGE_SIZE,
  type BelehrungInvitationRow,
  type BelehrungMonitorListResult,
  type BelehrungMonitorLoad,
  type BelehrungOshProblemRow,
  type BelehrungWaitingRow,
  type BelehrungenDashboardCounts,
  type BelehrungenView,
  type OfficeBelehrungListResult,
} from "@/lib/office/belehrungen-types";

// Read-only Belehrungen overview for Lohn. Every function takes the Lohn user's id from the verified session
// (lib/lohn/session.ts) and nothing else: the lohn_* RPCs resolve the branch from lohn_users themselves, cannot
// be handed a branch, and fail closed (42501) for an id that is not a Lohn user. There is deliberately no
// write path in this file: Lohn never sends invitations, edits mappings or triggers exports.

export async function getLohnBelehrungenCounts(lohnUserId: string): Promise<BelehrungenDashboardCounts> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("lohn_get_belehrungen_summary", { p_lohn_user_id: lohnUserId });
  try {
    if (error) throw new Error("rpc error");
    return mapSummaryRows(data);
  } catch {
    console.error("Failed to load lohn Belehrungen summary", { code: error?.code ?? "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to load lohn Belehrungen summary");
  }
}

export async function listLohnBelehrungen(
  lohnUserId: string,
  view: BelehrungenView,
  page: number,
): Promise<OfficeBelehrungListResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("lohn_list_belehrungen", {
    p_lohn_user_id: lohnUserId,
    p_view: view,
    p_page: page,
    p_page_size: BELEHRUNGEN_PAGE_SIZE,
  });
  try {
    if (error) throw new Error("rpc error");
    return mapClassicList(data, page);
  } catch {
    console.error("Failed to list lohn Belehrungen", { code: error?.code ?? "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to list lohn Belehrungen");
  }
}

function listMonitor<T>(
  lohnUserId: string,
  view: "einladungen" | "wartet_auf_mitarbeiter" | "osh_fehler",
  page: number,
  map: (data: unknown, page: number) => BelehrungMonitorListResult<T>,
): Promise<BelehrungMonitorLoad<T>> {
  const supabase = createAdminClient();
  return loadMonitorView(
    view,
    () =>
      supabase.rpc("lohn_list_belehrungen", {
        p_lohn_user_id: lohnUserId,
        p_view: view,
        p_page: page,
        p_page_size: BELEHRUNGEN_PAGE_SIZE,
      }),
    (data) => map(data, page),
  );
}

export function listLohnBelehrungInvitations(lohnUserId: string, page: number): Promise<BelehrungMonitorLoad<BelehrungInvitationRow>> {
  return listMonitor(lohnUserId, "einladungen", page, mapInvitationList);
}

export function listLohnBelehrungWaiting(lohnUserId: string, page: number): Promise<BelehrungMonitorLoad<BelehrungWaitingRow>> {
  return listMonitor(lohnUserId, "wartet_auf_mitarbeiter", page, mapWaitingList);
}

export function listLohnBelehrungOshProblems(lohnUserId: string, page: number): Promise<BelehrungMonitorLoad<BelehrungOshProblemRow>> {
  return listMonitor(lohnUserId, "osh_fehler", page, mapOshProblemList);
}
