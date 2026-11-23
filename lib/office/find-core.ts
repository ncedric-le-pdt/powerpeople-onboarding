import "server-only";
import { nameMatches } from "@/lib/office/find-match";
import { FIND_MAX_MATCHES, type FindMatch } from "@/lib/office/find-types";
import { formatApplicantName } from "@/lib/office/applicant-labels";

/** A table row reduced to what find needs: stable id and the person's name, in display order. */
export type FindRow = { id: string; firstName: string | null; lastName: string | null; label?: string };

export const FIND_FETCH_PAGE_SIZE = 100;
const MAX_ROWS = 5000;

/** Reads a paginated, ordered list completely (bounded). */
export async function allPages<T>(load: (page: number) => Promise<{ items: T[]; totalCount: number }>): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; out.length < MAX_ROWS; page += 1) {
    const result = await load(page);
    out.push(...result.items);
    if (result.items.length === 0 || out.length >= result.totalCount) break;
  }
  return out;
}

/**
 * The one matching core of every find-in-table source (Office and Lohn): `rows` are the complete table in display
 * order; a row matches by name (`nameMatches`) or, when the table's own search is richer than names (e-mail,
 * Personalnummer, zvoove id), by membership in `matchIds` that the table's existing search RPC produced. The page of
 * each match is derived from its position in the unfiltered, sorted table.
 */
export function computeMatches(
  rows: FindRow[],
  pageSize: number,
  term: string,
  matchIds?: Set<string>,
): { matches: FindMatch[]; total: number; truncated: boolean } {
  const matches: FindMatch[] = [];
  let total = 0;
  rows.forEach((row, index) => {
    const hit = matchIds ? matchIds.has(row.id) : nameMatches(row.firstName, row.lastName, term);
    if (!hit) return;
    total += 1;
    if (matches.length < FIND_MAX_MATCHES) {
      matches.push({
        id: row.id,
        page: Math.floor(index / pageSize) + 1,
        label: row.label ?? formatApplicantName(row.firstName, row.lastName),
      });
    }
  });
  return { matches, total, truncated: total > matches.length };
}
