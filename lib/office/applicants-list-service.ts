import "server-only";
import { loadNotAttendedStates } from "@/lib/office/not-attended-service";
import { loadOperationalStates, operationalStateOrDefault, type OperationalState } from "@/lib/office/operational-outcome-service";
import { createAdminClient } from "@/lib/supabase/admin";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";
import type { Branch } from "@/lib/data/branches";
import { APPLICANT_LIST_PAGE_SIZE } from "@/lib/office/applicant-list-params";

export type OfficeApplicantStatus = "in_progress" | "submitted" | "completed" | "archived";

export type OfficeApplicantCurrentStatus =
  | "school_student"
  | "university_student"
  | "apprentice"
  | "employed"
  | "working_student"
  | "job_seeking"
  | "other";

export type OfficeApplicantSortBy = "name" | "status" | "last_activity" | "created";
export type OfficeApplicantSortDir = "asc" | "desc";

export type OfficeApplicantListItem = {
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  email: string;
  status: OfficeApplicantStatus;
  currentStep: number;
  currentStatus: OfficeApplicantCurrentStatus | null;
  lastActivityAt: string | null;
  createdAt: string;
  /** null for any applicant with no Office review workflow yet (still 'in_progress' — see Ticket 5.13.4's migration). */
  workflowStatus: OfficeWorkflowStatus | null;
  /** Office marked this (never submitted) applicant "Nicht angetreten". */
  notAttended?: boolean;
  /** Started onboarding, not submitted, not yet marked: Office may mark "Nicht angetreten". */
  canMarkNotAttended?: boolean;
  /** Post-submission operational outcome ("active" when none). */
  operationalOutcome?: OperationalState["outcome"];
  canMarkNichtAngetreten?: boolean;
  canMarkManuellErledigt?: boolean;
};

export type OfficeApplicantListFilters = {
  search?: string | null;
  status?: OfficeApplicantStatus | null;
  currentStatus?: OfficeApplicantCurrentStatus | null;
  /** Multiple values are OR'd together server-side (office_list_applicants' p_workflow_status is a text[]). */
  workflowStatus?: OfficeWorkflowStatus[] | null;
  /**
   * "active" (default) hides applicants with an operational outcome; "history" shows only those (both
   * representations of "Nicht angetreten" and "Manuell erledigt"); "nicht_angetreten" / "manuell_erledigt" are the
   * explicit status filters. Archived applicants are never returned.
   */
  operationalView?: "active" | "history" | "nicht_angetreten" | "manuell_erledigt";
  page?: number;
  pageSize?: number;
  sortBy?: OfficeApplicantSortBy;
  sortDir?: OfficeApplicantSortDir;
};

export type OfficeApplicantListResult = {
  items: OfficeApplicantListItem[];
  totalCount: number;
  page: number;
  pageSize: number;
};

const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_SIZE = APPLICANT_LIST_PAGE_SIZE;
const DEFAULT_SORT_BY: OfficeApplicantSortBy = "last_activity";
const DEFAULT_SORT_DIR: OfficeApplicantSortDir = "desc";

type OfficeListApplicantsRpcItem = {
  applicant_id: string;
  first_name: string | null;
  last_name: string | null;
  email: string;
  status: OfficeApplicantStatus;
  current_step: number;
  current_status: OfficeApplicantCurrentStatus | null;
  last_activity_at: string | null;
  created_at: string;
  workflow_status: OfficeWorkflowStatus | null;
};

type OfficeListApplicantsRpcRow = {
  items: OfficeListApplicantsRpcItem[];
  total_count: number | string;
};

const GENERIC_ERROR_MESSAGE = "Failed to list office applicants";

/**
 * Loads one page of the Office applicant list via the office_list_applicants
 * RPC (SECURITY DEFINER, service_role-only) — the sole data-access path for
 * this view. No caller of this function ever passes broader access than the
 * RPC itself exposes: iban/tax_id/resume_token_hash/resume_token_id are not
 * among its returned columns at all.
 *
 * status omitted/undefined means the RPC's own default (every status except
 * 'archived'); pass status: "archived" explicitly to see archived
 * applicants.
 *
 * Throws on any RPC/infrastructure failure (a genuine Postgrest error, or a
 * response that doesn't match the RPC's guaranteed one-row shape) — never
 * returns an empty/null result to signal one. This mirrors the distinction
 * lib/office/session.ts's verifyOfficeSession() already establishes for the
 * Office area: a valid "no applicants match" result and an infrastructure
 * failure are different outcomes that must never collapse into the same
 * shape, so the eventual UI can never misread a failed call as "there are
 * no applicants." A thrown error here is expected to propagate to a Server
 * Component that lets it surface via the existing app/office/error.tsx
 * boundary, exactly like verifyOfficeSession()'s own thrown errors do.
 * The thrown Error carries only a fixed, generic message — the actual
 * Supabase error code/detail is logged server-side only and never attached
 * to the thrown Error, so no backend detail can reach the browser.
 */
export async function listOfficeApplicants(
  officeBranch: Branch,
  filters: OfficeApplicantListFilters = {},
): Promise<OfficeApplicantListResult> {
  const supabase = createAdminClient();
  const page = filters.page ?? DEFAULT_PAGE;
  const pageSize = filters.pageSize ?? DEFAULT_PAGE_SIZE;
  const trimmedSearch = filters.search?.trim();

  const { data, error } = await supabase.rpc("office_list_applicants", {
    p_search: trimmedSearch ? trimmedSearch : null,
    p_status: filters.status ?? null,
    p_current_status: filters.currentStatus ?? null,
    p_page: page,
    p_page_size: pageSize,
    p_sort_by: filters.sortBy ?? DEFAULT_SORT_BY,
    p_sort_dir: filters.sortDir ?? DEFAULT_SORT_DIR,
    p_workflow_status: filters.workflowStatus ?? null,
    p_office_branch: officeBranch,
    p_operational_view: filters.operationalView ?? "active",
  });

  if (error) {
    console.error("Failed to list office applicants", {
      code: error.code ?? "UNKNOWN",
    });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  // office_list_applicants always returns exactly one row (items +
  // total_count) — see the migration's own comment. Anything else (zero
  // rows, more than one, a missing `items`/`total_count`) is a contract
  // violation, not "no applicants," so it's treated as an infrastructure
  // failure too, not silently coerced into an empty result.
  const rows = data as OfficeListApplicantsRpcRow[] | null;
  const row = rows?.length === 1 ? rows[0] : undefined;
  if (!row || !Array.isArray(row.items) || row.total_count === undefined || row.total_count === null) {
    console.error("Failed to list office applicants", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  const notAttendedStates = await loadNotAttendedStates(new Map(row.items.map((item) => [item.applicant_id, item.status])));

  const operationalStates = await loadOperationalStates(
    row.items.map((item) => item.applicant_id),
    officeBranch,
  );

  return {
    items: row.items.map((item) => ({
      applicantId: item.applicant_id,
      firstName: item.first_name,
      lastName: item.last_name,
      email: item.email,
      status: item.status,
      currentStep: item.current_step,
      currentStatus: item.current_status,
      lastActivityAt: item.last_activity_at,
      createdAt: item.created_at,
      workflowStatus: item.workflow_status,
      notAttended: notAttendedStates.get(item.applicant_id)?.notAttended ?? false,
      canMarkNotAttended: notAttendedStates.get(item.applicant_id)?.canMarkNotAttended ?? false,
      operationalOutcome: operationalStateOrDefault(operationalStates, item.applicant_id).outcome,
      canMarkNichtAngetreten: operationalStateOrDefault(operationalStates, item.applicant_id).canMarkNichtAngetreten,
      canMarkManuellErledigt: operationalStateOrDefault(operationalStates, item.applicant_id).canMarkManuellErledigt,
    })),
    totalCount: Number(row.total_count),
    page,
    pageSize,
  };
}
