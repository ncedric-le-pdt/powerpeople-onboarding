import {
  APPLICANT_LIST_PAGE_SIZE,
  buildApplicantListHref,
  parseApplicantListParams,
  type ApplicantListParams,
  type RawApplicantListSearchParams,
} from "@/lib/office/applicant-list-params";

/** The dashboard sections whose list Previous/Next can walk (Neu = office_list_applicants filtered to "new", the others come from office_get_dashboard_summary). */
export type ApplicantNavigationDashboardSource = "dashboard-new" | "dashboard-export-ready" | "dashboard-exported";

/** The Office pages with their own paginated table of applicants — opened from there, the detail page only needs to know where to return to. */
export type ApplicantNavigationPageSource = "updates" | "export-history" | "invitations" | "communication-history" | "archive";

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
  | { source: ApplicantNavigationDashboardSource; position: number }
  /** A paginated Office page — return-to-that-page (and page number) only, no Previous/Next. */
  | { source: ApplicantNavigationPageSource; page: number };

/** Where the detail page's back link goes — always an internal Office path built here, never taken from the URL. */
export type ApplicantBackLink = { href: string; label: string };

const PAGE_SOURCE_BACK_LINKS: Record<ApplicantNavigationPageSource, { path: string; label: string }> = {
  updates: { path: "/office/updates", label: "Zurück zur Aktualisierung" },
  "export-history": { path: "/office/export-history", label: "Zurück zum Exportverlauf" },
  invitations: { path: "/office/invitations", label: "Zurück zu Einladungen" },
  "communication-history": { path: "/office/communication-history", label: "Zurück zum Kommunikationsverlauf" },
  archive: { path: "/office/archive", label: "Zurück zum Archiv" },
};

const DASHBOARD_SOURCES: readonly ApplicantNavigationDashboardSource[] = [
  "dashboard-new",
  "dashboard-export-ready",
  "dashboard-exported",
];

// Generous upper bound for a dashboard section's length — anything
// larger is a tampered URL, not a real position.
const MAX_DASHBOARD_POSITION = 9_999;
const MAX_PAGE = 9_999;

const PAGE_SOURCES = Object.keys(PAGE_SOURCE_BACK_LINKS) as ApplicantNavigationPageSource[];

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

  if (from !== undefined && (PAGE_SOURCES as readonly string[]).includes(from)) {
    // A missing/malformed page just means page 1 — the origin is still known.
    const page = parsePosition(raw.page, MAX_PAGE) ?? 1;
    return { source: from as ApplicantNavigationPageSource, page: Math.max(1, page) };
  }

  return null;
}

/**
 * The back link for the detail page. Derived only from the parsed,
 * whitelisted context — an unknown/missing/tampered `from` yields the
 * Bewerber:innen fallback, so no URL parameter can ever name a
 * destination.
 */
export function getApplicantBackLink(context: ApplicantNavigationContext | null): ApplicantBackLink {
  if (context?.source === "list") {
    return { href: buildApplicantListHref(context.list, {}), label: "Zurück zu Bewerber:innen" };
  }
  if (context && (DASHBOARD_SOURCES as readonly string[]).includes(context.source)) {
    return { href: "/office", label: "Zurück zum Dashboard" };
  }
  if (context && "page" in context) {
    const { path, label } = PAGE_SOURCE_BACK_LINKS[context.source];
    return { href: context.page > 1 ? `${path}?page=${context.page}` : path, label };
  }
  return { href: "/office/applicants", label: "Zurück zu Bewerber:innen" };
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

  if ("page" in context) {
    const params = new URLSearchParams({ from: context.source });
    if (context.page > 1) params.set("page", String(context.page));
    return `${path}?${params.toString()}`;
  }

  const params = new URLSearchParams({ from: context.source, pos: String(context.position) });
  if (context.source === "list") {
    const listQuery = buildApplicantListHref(context.list, {}).split("?")[1] ?? "";
    for (const [key, value] of new URLSearchParams(listQuery)) {
      params.append(key, value);
    }
  }
  return `${path}?${params.toString()}`;
}
