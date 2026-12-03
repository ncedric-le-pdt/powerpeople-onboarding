import type {
  OfficeApplicantCurrentStatus,
  OfficeApplicantSortBy,
  OfficeApplicantSortDir,
  OfficeApplicantStatus,
} from "@/lib/office/applicants-list-service";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";

const VALID_STATUSES: readonly OfficeApplicantStatus[] = [
  "in_progress",
  "submitted",
  "completed",
  "archived",
];

const VALID_CURRENT_STATUSES: readonly OfficeApplicantCurrentStatus[] = [
  "school_student",
  "university_student",
  "apprentice",
  "employed",
  "working_student",
  "job_seeking",
  "other",
];

const VALID_SORT_BY: readonly OfficeApplicantSortBy[] = ["name", "status", "last_activity", "created"];
const VALID_SORT_DIR: readonly OfficeApplicantSortDir[] = ["asc", "desc"];

const VALID_WORKFLOW_STATUSES: readonly OfficeWorkflowStatus[] = [
  "new",
  "missing_info_requested",
  "supplied",
  "export_ready",
  "exported",
];

export const DEFAULT_SORT_BY: OfficeApplicantSortBy = "last_activity";
export const DEFAULT_SORT_DIR: OfficeApplicantSortDir = "desc";

/** Rows per page on the Office applicant list — shared with applicant Previous/Next navigation, which must page through the list exactly like the list page does. */
export const APPLICANT_LIST_PAGE_SIZE = 25;

export type ApplicantListParams = {
  search: string | null;
  status: OfficeApplicantStatus | null;
  currentStatus: OfficeApplicantCurrentStatus | null;
  /** null means "no workflow-status filter"; multiple values are OR'd together (e.g. the "In Nachreichung" KPI card links to both missing_info_requested and supplied at once). */
  workflowStatus: OfficeWorkflowStatus[] | null;
  page: number;
  sortBy: OfficeApplicantSortBy;
  sortDir: OfficeApplicantSortDir;
  /**
   * Which applicants the list shows. Default "active" hides concluded applicants. "history" lists every applicant with
   * an operational outcome; "nicht_angetreten" / "manuell_erledigt" are the explicit status filters (the Bewerberstatus
   * select writes them as `?status=`). Archived applicants are never listed, whatever the view.
   */
  view?: ApplicantListView;
};

export type ApplicantListView = "active" | "history" | "nicht_angetreten" | "manuell_erledigt";

/** The two outcome values the Bewerberstatus filter offers next to the onboarding statuses. */
export const OUTCOME_FILTER_VALUES = ["nicht_angetreten", "manuell_erledigt"] as const;
export type OutcomeFilterValue = (typeof OUTCOME_FILTER_VALUES)[number];

export function isOutcomeView(view: ApplicantListView | undefined): view is OutcomeFilterValue {
  return view === "nicht_angetreten" || view === "manuell_erledigt";
}

export type RawApplicantListSearchParams = Record<string, string | string[] | undefined>;

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function isOneOf<T extends string>(value: string | undefined, allowed: readonly T[]): value is T {
  return value !== undefined && (allowed as readonly string[]).includes(value);
}

/**
 * Parses the comma-separated `?workflowStatus=` param into a deduped,
 * validated array — an unknown/malformed entry drops just that entry
 * rather than invalidating the whole filter (same "degrade gracefully"
 * posture as every other field here); an empty result (nothing valid)
 * is treated the same as "no filter", not an empty non-null array.
 */
function parseWorkflowStatuses(raw: string | string[] | undefined): OfficeWorkflowStatus[] | null {
  const value = firstValue(raw);
  if (value === undefined) return null;

  const values = Array.from(
    new Set(
      value
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry): entry is OfficeWorkflowStatus => isOneOf(entry, VALID_WORKFLOW_STATUSES)),
    ),
  );
  return values.length > 0 ? values : null;
}

/**
 * Normalizes raw Next.js URL search params into a safe, RPC-ready shape.
 * Every field falls back to a safe default when missing, malformed, or
 * not one of the values office_list_applicants actually accepts — a
 * tampered or stale URL (e.g. `?sort=DROP TABLE` or `?page=-1`) must
 * degrade gracefully in the UI, never reach the RPC as-is and trigger a
 * P0004 that the Office error boundary would then have to handle as an
 * infrastructure failure.
 */
export function parseApplicantListParams(raw: RawApplicantListSearchParams): ApplicantListParams {
  const trimmedSearch = firstValue(raw.search)?.trim();
  const search = trimmedSearch ? trimmedSearch : null;

  const rawStatus = firstValue(raw.status);
  const status = isOneOf(rawStatus, VALID_STATUSES) ? rawStatus : null;
  const outcomeView = isOneOf(rawStatus, OUTCOME_FILTER_VALUES) ? rawStatus : null;

  const rawCurrentStatus = firstValue(raw.currentStatus);
  const currentStatus = isOneOf(rawCurrentStatus, VALID_CURRENT_STATUSES) ? rawCurrentStatus : null;

  const workflowStatus = parseWorkflowStatuses(raw.workflowStatus);

  const rawPage = firstValue(raw.page);
  const parsedPage = rawPage !== undefined ? Number.parseInt(rawPage, 10) : NaN;
  const page = Number.isInteger(parsedPage) && parsedPage >= 1 ? parsedPage : 1;

  const rawSortBy = firstValue(raw.sort);
  const sortBy = isOneOf(rawSortBy, VALID_SORT_BY) ? rawSortBy : DEFAULT_SORT_BY;

  const rawSortDir = firstValue(raw.dir);
  const sortDir = isOneOf(rawSortDir, VALID_SORT_DIR) ? rawSortDir : DEFAULT_SORT_DIR;

  const history = firstValue(raw.ansicht) === "verlauf";
  const view: ApplicantListView | null = outcomeView ?? (history ? "history" : null);

  return { search, status, currentStatus, workflowStatus, page, sortBy, sortDir, ...(view ? { view } : {}) };
}

/**
 * Builds the canonical `/office/applicants` URL for a given params state,
 * applying `overrides` on top of `current` first. Default-matching values
 * are omitted from the query string entirely, so the "no filters, first
 * page, default sort" URL is always the bare `/office/applicants` — the
 * single source of truth every filter/sort/pagination control navigates
 * through, so the URL never drifts from what parseApplicantListParams
 * would derive from it. Multiple workflow statuses are joined with a
 * comma (e.g. `?workflowStatus=missing_info_requested,supplied`).
 */
export function buildApplicantListHref(
  current: ApplicantListParams,
  overrides: Partial<ApplicantListParams>,
): string {
  const next: ApplicantListParams = { ...current, ...overrides };
  const params = new URLSearchParams();

  if (next.search) params.set("search", next.search);
  if (isOutcomeView(next.view)) params.set("status", next.view);
  else if (next.status) params.set("status", next.status);
  if (next.currentStatus) params.set("currentStatus", next.currentStatus);
  if (next.workflowStatus && next.workflowStatus.length > 0) {
    params.set("workflowStatus", next.workflowStatus.join(","));
  }
  if (next.page > 1) params.set("page", String(next.page));
  if (next.sortBy !== DEFAULT_SORT_BY) params.set("sort", next.sortBy);
  if (next.sortDir !== DEFAULT_SORT_DIR) params.set("dir", next.sortDir);
  if (next.view === "history") params.set("ansicht", "verlauf");

  const queryString = params.toString();
  return queryString ? `/office/applicants?${queryString}` : "/office/applicants";
}
