import "server-only";
import { allPages, computeMatches, FIND_FETCH_PAGE_SIZE, type FindRow } from "@/lib/office/find-core";
import type { FindMatch } from "@/lib/office/find-types";
import { listLohnArchivedApplicants } from "@/lib/lohn/archive-service";
import { ARCHIVE_PAGE_SIZE, parseArchiveListParams } from "@/lib/office/archive-service";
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

/** Archiv / Aufbewahrung / Löschprüfung: the same complete, ordered dataset the Lohn archive tables render. */
export const LOHN_ARCHIVE_SOURCE = "lohn-archive";

export function isLohnFindSource(name: string): boolean {
  return name === "lohn-dashboard" || name === LOHN_ARCHIVE_SOURCE || Object.prototype.hasOwnProperty.call(LOHN_SOURCES, name);
}

export async function findLohnMatches(
  source: string,
  userId: string,
  term: string,
  currentSearch: string | null,
  params: Record<string, string> = {},
): Promise<{ matches: FindMatch[]; total: number; truncated: boolean }> {
  if (source === LOHN_ARCHIVE_SOURCE) {
    // Same shape as the Office source: the view and outcome filter define the table, the term is matched on names.
    const base = parseArchiveListParams({ view: params.view, outcome: params.outcome });
    const rows = await allPages((page) => listLohnArchivedApplicants(userId, { ...base, search: null, page }));
    return computeMatches(rows.map(toRow), ARCHIVE_PAGE_SIZE, term);
  }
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
