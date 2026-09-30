import {
  APPLICANT_LIST_PAGE_SIZE,
  buildApplicantListHref,
  parseApplicantListParams,
  type ApplicantListParams,
  type RawApplicantListSearchParams,
} from "@/lib/office/applicant-list-params";

/** The dashboard sections an applicant detail page can be opened from — each one maps to one list in office_get_dashboard_summary. */
export type ApplicantNavigationDashboardSource = "dashboard-recent" | "dashboard-export-ready" | "dashboard-exported";

/**
 * Where an Office user opened an applicant from, carried on the detail
 * page's URL so Previous/Next can walk that same list. `position` is the
 * applicant's 0-based index within the list page (source "list") or
 * within the dashboard section — only a hint: the detail page always
 * re-locates the applicant in a fresh, branch-scoped list and uses
 * `position` only when the applicant has since left that list (e.g.
 * after its workflow status changed).
 */
export type ApplicantNavigationContext =
  | { source: "list"; list: ApplicantListParams; position: number }
  | { source: ApplicantNavigationDashboardSource; position: number };

const DASHBOARD_SOURCES: readonly ApplicantNavigationDashboardSource[] = [
  "dashboard-recent",
  "dashboard-export-ready",
  "dashboard-exported",
];

// Generous upper bound for a dashboard section's length — anything
// larger is a tampered URL, not a real position.
const MAX_DASHBOARD_POSITION = 9_999;

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function parsePosition(raw: string | string[] | undefined, max: number): number | null {
  const value = firstValue(raw);
  if (value === undefined || !/^\d{1,5}$/.test(value)) return null;
  const position = Number.parseInt(value, 10);
  return position <= max ? position : null;
}

/**
 * Parses the navigation context from the detail page's raw search
 * params. Returns null — "no Previous/Next" — for a missing, unknown or
 * malformed context (e.g. a detail page opened from search suggestions,
 * export history or a bookmarked bare URL), never a guessed one. List
 * params go through parseApplicantListParams, the same normalization
 * the list page itself uses, so a tampered value degrades exactly like
 * it would on the list.
 */
export function parseApplicantNavigationContext(raw: RawApplicantListSearchParams): ApplicantNavigationContext | null {
  const from = firstValue(raw.from);

  if (from === "list") {
    const position = parsePosition(raw.pos, APPLICANT_LIST_PAGE_SIZE - 1);
    if (position === null) return null;
    return { source: "list", list: parseApplicantListParams(raw), position };
  }

  if (from !== undefined && (DASHBOARD_SOURCES as readonly string[]).includes(from)) {
    const position = parsePosition(raw.pos, MAX_DASHBOARD_POSITION);
    if (position === null) return null;
    return { source: from as ApplicantNavigationDashboardSource, position };
  }

  return null;
}

/**
 * Builds `/office/applicants/[applicantId]` carrying the given
 * navigation context. The list part reuses buildApplicantListHref's own
 * query string, so the detail URL stores filters/sort/page under exactly
 * the keys the list page reads.
 */
export function buildApplicantDetailHref(applicantId: string, context: ApplicantNavigationContext | null): string {
  const path = `/office/applicants/${applicantId}`;
  if (!context) return path;

  const params = new URLSearchParams({ from: context.source, pos: String(context.position) });
  if (context.source === "list") {
    const listQuery = buildApplicantListHref(context.list, {}).split("?")[1] ?? "";
    for (const [key, value] of new URLSearchParams(listQuery)) {
      params.append(key, value);
    }
  }
  return `${path}?${params.toString()}`;
}
