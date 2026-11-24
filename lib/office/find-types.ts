/** One match of a find-in-table search: a stable record id (never a row index), the page it is on and its label. */
export type FindMatch = { id: string; page: number; label: string };

export type FindResponse = { matches: FindMatch[]; total: number; truncated: boolean };

export const FIND_MAX_MATCHES = 500;
