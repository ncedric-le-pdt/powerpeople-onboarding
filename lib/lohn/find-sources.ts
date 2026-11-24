import "server-only";
import { allPages, computeMatches, FIND_FETCH_PAGE_SIZE, type FindRow } from "@/lib/office/find-core";
import type { FindMatch } from "@/lib/office/find-types";
import {
  isLohnReviewState,
  listLohnReviews,
  LOHN_DASHBOARD_LIST_SIZE,
  LOHN_LIST_PAGE_SIZE,
  type LohnReviewState,
} from "@/lib/lohn/review-service";

async function stateRows(userId: string, state: LohnReviewState, search: string | null, term?: string) {
  const list = (s: string | null) => allPages((page) => listLohnReviews(userId, state, page, FIND_FETCH_PAGE_SIZE, s));
  return list(search).then(async (items) => ({
    items,
    ids: term !== undefined ? new Set((await list(term)).map((i) => i.applicantId)) : undefined,
  }));
}

const toRow = (i: { applicantId: string; firstName: string | null; lastName: string | null }): FindRow => ({
  id: i.applicantId,
  firstName: i.firstName,
  lastName: i.lastName,
});

/**
 * Lohn tables. Branch scoping lives in the lohn_* RPCs (they re-resolve the caller from lohn_users), so the user id
 * is the only input. Matches use the tables' own search (name or Personalnummer), rows are the table as displayed.
 */
export const LOHN_SOURCES = {
  "lohn-exported": { pageSize: LOHN_LIST_PAGE_SIZE, state: "exported" },
  "lohn-recent": { pageSize: LOHN_LIST_PAGE_SIZE, state: "recent" },
  "lohn-completed": { pageSize: LOHN_LIST_PAGE_SIZE, state: "completed" },
} as const;

export function isLohnFindSource(name: string): boolean {
  return name === "lohn-dashboard" || Object.prototype.hasOwnProperty.call(LOHN_SOURCES, name);
}

export async function findLohnMatches(
  source: string,
  userId: string,
  term: string,
  currentSearch: string | null,
): Promise<{ matches: FindMatch[]; total: number; truncated: boolean }> {
  if (source === "lohn-dashboard") {
    // The dashboard shows the newest few of "Exportiert" and of "Erledigt" on one page; find works on those rows.
    const states: LohnReviewState[] = ["exported", "completed"];
    const shown: FindRow[] = [];
    const hit = new Set<string>();
    for (const state of states) {
      const rows = await listLohnReviews(userId, state, 1, LOHN_DASHBOARD_LIST_SIZE, currentSearch);
      const all = await listLohnReviews(userId, state, 1, FIND_FETCH_PAGE_SIZE, term);
      const hits = new Set(all.items.map((i) => i.applicantId));
      for (const i of rows.items) {
        shown.push(toRow(i));
        if (hits.has(i.applicantId)) hit.add(i.applicantId);
      }
    }
    return computeMatches(shown, shown.length || 1, term, hit);
  }
  const def = (LOHN_SOURCES as Record<string, { pageSize: number; state: string }>)[source];
  if (!def || !isLohnReviewState(def.state)) throw new Error("unknown source");
  const { items, ids } = await stateRows(userId, def.state, currentSearch, term);
  return computeMatches(items.map(toRow), def.pageSize, term, ids);
}
