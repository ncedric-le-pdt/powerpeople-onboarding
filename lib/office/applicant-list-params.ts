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
  "job_seeking",
  "other",
];

const VALID_SORT_BY: readonly OfficeApplicantSortBy[] = ["name", "status", "last_activity", "created"];
const VALID_SORT_DIR: readonly OfficeApplicantSortDir[] = ["asc", "desc"];

const VALID_WORKFLOW_STATUSES: readonly OfficeWorkflowStatus[] = [
  "submitted",
  "in_review",
  "clarification_required",
  "applicant_corrected",
  "approved",
  "export_ready",
];

export const DEFAULT_SORT_BY: OfficeApplicantSortBy = "last_activity";
export const DEFAULT_SORT_DIR: OfficeApplicantSortDir = "desc";

export type ApplicantListParams = {
  search: string | null;
  status: OfficeApplicantStatus | null;
  currentStatus: OfficeApplicantCurrentStatus | null;
  workflowStatus: OfficeWorkflowStatus | null;
  page: number;
  sortBy: OfficeApplicantSortBy;
  sortDir: OfficeApplicantSortDir;
};

export type RawApplicantListSearchParams = Record<string, string | string[] | undefined>;

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function isOneOf<T extends string>(value: string | undefined, allowed: readonly T[]): value is T {
  return value !== undefined && (allowed as readonly string[]).includes(value);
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

  const rawCurrentStatus = firstValue(raw.currentStatus);
  const currentStatus = isOneOf(rawCurrentStatus, VALID_CURRENT_STATUSES) ? rawCurrentStatus : null;

  const rawWorkflowStatus = firstValue(raw.workflowStatus);
  const workflowStatus = isOneOf(rawWorkflowStatus, VALID_WORKFLOW_STATUSES) ? rawWorkflowStatus : null;

  const rawPage = firstValue(raw.page);
  const parsedPage = rawPage !== undefined ? Number.parseInt(rawPage, 10) : NaN;
  const page = Number.isInteger(parsedPage) && parsedPage >= 1 ? parsedPage : 1;

  const rawSortBy = firstValue(raw.sort);
  const sortBy = isOneOf(rawSortBy, VALID_SORT_BY) ? rawSortBy : DEFAULT_SORT_BY;

  const rawSortDir = firstValue(raw.dir);
  const sortDir = isOneOf(rawSortDir, VALID_SORT_DIR) ? rawSortDir : DEFAULT_SORT_DIR;

  return { search, status, currentStatus, workflowStatus, page, sortBy, sortDir };
}

/**
 * Builds the canonical `/office/applicants` URL for a given params state,
 * applying `overrides` on top of `current` first. Default-matching values
 * are omitted from the query string entirely, so the "no filters, first
 * page, default sort" URL is always the bare `/office/applicants` — the
 * single source of truth every filter/sort/pagination control navigates
 * through, so the URL never drifts from what parseApplicantListParams
 * would derive from it.
 */
export function buildApplicantListHref(
  current: ApplicantListParams,
  overrides: Partial<ApplicantListParams>,
): string {
  const next: ApplicantListParams = { ...current, ...overrides };
  const params = new URLSearchParams();

  if (next.search) params.set("search", next.search);
  if (next.status) params.set("status", next.status);
  if (next.currentStatus) params.set("currentStatus", next.currentStatus);
  if (next.workflowStatus) params.set("workflowStatus", next.workflowStatus);
  if (next.page > 1) params.set("page", String(next.page));
  if (next.sortBy !== DEFAULT_SORT_BY) params.set("sort", next.sortBy);
  if (next.sortDir !== DEFAULT_SORT_DIR) params.set("dir", next.sortDir);

  const queryString = params.toString();
  return queryString ? `/office/applicants?${queryString}` : "/office/applicants";
}
