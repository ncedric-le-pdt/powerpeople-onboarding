// Deliberately no "server-only": the client-side filter component
// builds its navigation URLs with the same helpers the page uses to
// parse them.

export const INVITATION_CATEGORIES = [
  "awaiting_release",
  "sent",
  "pending",
  "invitation_failed",
  "action_required",
  "dismissed",
] as const;
export type InvitationCategory = (typeof INVITATION_CATEGORIES)[number];

export type OfficeInvitationListParams = {
  search: string | null;
  category: InvitationCategory | null;
  page: number;
};

const DEFAULT_PAGE = 1;
const VALID_PAGE_PATTERN = /^\d+$/;
const MAX_SEARCH_LENGTH = 200;

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Normalizes raw `?q=&category=&page=` search params. Anything
 * malformed degrades to its safe default rather than reaching the RPC.
 */
export function parseOfficeInvitationListParams(
  raw: Record<string, string | string[] | undefined>,
): OfficeInvitationListParams {
  const rawSearch = firstValue(raw.q)?.trim() ?? "";
  const search = rawSearch.length > 0 ? rawSearch.slice(0, MAX_SEARCH_LENGTH) : null;

  const rawCategory = firstValue(raw.category);
  const category = (INVITATION_CATEGORIES as readonly string[]).includes(rawCategory ?? "")
    ? (rawCategory as InvitationCategory)
    : null;

  const rawPage = firstValue(raw.page);
  let page = DEFAULT_PAGE;
  if (rawPage !== undefined && VALID_PAGE_PATTERN.test(rawPage)) {
    const parsed = Number.parseInt(rawPage, 10);
    if (Number.isInteger(parsed) && parsed >= 1) {
      page = parsed;
    }
  }

  return { search, category, page };
}

/** Builds the list URL, dropping empty/default params. */
export function buildOfficeInvitationListHref(params: Partial<OfficeInvitationListParams>): string {
  const query = new URLSearchParams();
  if (params.search) query.set("q", params.search);
  if (params.category) query.set("category", params.category);
  if (params.page && params.page > 1) query.set("page", String(params.page));
  const qs = query.toString();
  return qs ? `/office/invitations?${qs}` : "/office/invitations";
}
