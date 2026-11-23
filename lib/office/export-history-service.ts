import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Branch } from "@/lib/data/branches";
import {
  parseZvooveExportAttemptScope,
  ZVOOVE_EXPORT_ATTEMPT_STATUSES,
  type ZvooveExportAttemptScope,
  type ZvooveExportAttemptStatus,
} from "@/lib/office/zvoove-export-history-service";

const ZVOOVE_EXPORT_ATTEMPT_STATUS_SET = new Set<string>(ZVOOVE_EXPORT_ATTEMPT_STATUSES);

export type OfficeExportHistoryEntry = {
  exportId: string;
  generatedAt: string;
  generatedFilename: string;
  exportVersion: number;
  /** null when the office user account no longer resolves to a name (e.g. deleted auth.users row) — never a raw id. */
  generatedByName: string | null;
};

type OfficeGetApplicantExportHistoryRpcRow = {
  export_id: string;
  generated_at: string;
  generated_filename: string;
  export_version: number;
  generated_by_name: string | null;
};

const GENERIC_ERROR_MESSAGE = "Failed to load office applicant export history";

/**
 * Loads the full export history for one applicant via
 * office_get_applicant_export_history (SECURITY DEFINER,
 * service_role-only), newest first — the RPC itself owns the ordering
 * and the generated_by -> office_users.full_name resolution, so this
 * function never sees a raw office user id to accidentally leak.
 * Mirrors getOfficeApplicantWorkflowHistory's posture exactly: any RPC
 * error throws a generic Error for the existing app/office/error.tsx
 * boundary, never a silently empty array.
 */
export async function getOfficeApplicantExportHistory(
  applicantId: string,
  officeBranch: Branch,
): Promise<OfficeExportHistoryEntry[]> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_applicant_export_history", {
    p_applicant_id: applicantId,
    p_office_branch: officeBranch,
  });

  if (error) {
    console.error("Failed to load office applicant export history", { code: error.code ?? "UNKNOWN" });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  const rows = (data ?? []) as OfficeGetApplicantExportHistoryRpcRow[];
  return rows.map((row) => ({
    exportId: row.export_id,
    generatedAt: row.generated_at,
    generatedFilename: row.generated_filename,
    exportVersion: row.export_version,
    generatedByName: row.generated_by_name,
  }));
}

export type OfficeExportHistoryListItem = OfficeExportHistoryEntry & {
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
};

export type OfficeExportHistoryListResult = {
  items: OfficeExportHistoryListItem[];
  totalCount: number;
  page: number;
  pageSize: number;
};

type OfficeListExportHistoryRpcItem = {
  export_id: string;
  applicant_id: string;
  first_name: string | null;
  last_name: string | null;
  generated_at: string;
  generated_filename: string;
  export_version: number;
  generated_by_name: string | null;
};

type OfficeListExportHistoryRpcRow = {
  items: OfficeListExportHistoryRpcItem[];
  total_count: number | string;
};

const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_SIZE = 25;
const LIST_GENERIC_ERROR_MESSAGE = "Failed to list office export history";

/**
 * Loads one page of export history across every applicant, newest
 * first, via office_list_export_history (SECURITY DEFINER,
 * service_role-only) — the global counterpart to
 * getOfficeApplicantExportHistory above. Mirrors
 * listOfficeApplicants()'s own contract exactly: applicantId/firstName/
 * lastName are returned raw (not concatenated), formatted the same way
 * every other Office list already formats a name
 * (formatApplicantName()); generated_by is already resolved to a name
 * by the RPC itself, same as the per-applicant history read. Throws on
 * any RPC/infrastructure failure or a response that doesn't match the
 * RPC's guaranteed one-row shape — never returns an empty/null result
 * to signal one, same distinction listOfficeApplicants() itself
 * establishes.
 */
export async function listOfficeExportHistory(
  officeBranch: Branch,
  page: number = DEFAULT_PAGE,
  pageSize: number = DEFAULT_PAGE_SIZE,
): Promise<OfficeExportHistoryListResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_list_export_history", {
    p_page: page,
    p_page_size: pageSize,
    p_office_branch: officeBranch,
  });

  if (error) {
    console.error("Failed to list office export history", { code: error.code ?? "UNKNOWN" });
    throw new Error(LIST_GENERIC_ERROR_MESSAGE);
  }

  const rows = data as OfficeListExportHistoryRpcRow[] | null;
  const row = rows?.length === 1 ? rows[0] : undefined;
  if (!row || !Array.isArray(row.items) || row.total_count === undefined || row.total_count === null) {
    console.error("Failed to list office export history", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error(LIST_GENERIC_ERROR_MESSAGE);
  }

  return {
    items: row.items.map((item) => ({
      exportId: item.export_id,
      applicantId: item.applicant_id,
      firstName: item.first_name,
      lastName: item.last_name,
      generatedAt: item.generated_at,
      generatedFilename: item.generated_filename,
      exportVersion: item.export_version,
      generatedByName: item.generated_by_name,
    })),
    totalCount: Number(row.total_count),
    page,
    pageSize,
  };
}

const VALID_PAGE_PATTERN = /^\d+$/;

/**
 * Normalizes a raw `?page=` URL search param into a safe page number —
 * same "degrade to a safe default rather than reach the RPC with a bad
 * value" posture as parseApplicantListParams. A malformed/negative/
 * non-numeric value falls back to page 1, never reaches
 * office_list_export_history as-is.
 */
export function parseExportHistoryPage(raw: string | string[] | undefined): number {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || !VALID_PAGE_PATTERN.test(value)) {
    return DEFAULT_PAGE;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : DEFAULT_PAGE;
}

export type OfficeExportActivityBase = {
  entryId: string;
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  occurredAt: string;
  /** office_users.full_name, resolved by the RPC — null when the account no longer resolves to one, never a raw id. */
  actorName: string | null;
};

export type OfficeZipExportActivityItem = OfficeExportActivityBase & {
  kind: "zip";
  generatedFilename: string;
  exportVersion: number;
};

export type OfficeZvooveExportActivityItem = OfficeExportActivityBase & {
  kind: "zvoove";
  status: ZvooveExportAttemptStatus;
  scope: ZvooveExportAttemptScope;
  /** Raw, stored ExportErrorCode — rendered as a German explanation plus this code as secondary diagnostic text. */
  errorCode: string | null;
  personalnummer: string;
  /** Logical field names only (never values), exactly as recorded on the attempt. */
  attemptedFields: string[];
  documents: {
    total: number;
    succeeded: number;
    failed: number;
    reconciliationRequired: number;
  };
};

export type OfficeExportActivityItem = OfficeZipExportActivityItem | OfficeZvooveExportActivityItem;

export type OfficeExportActivityListResult = {
  items: OfficeExportActivityItem[];
  totalCount: number;
  page: number;
  pageSize: number;
};

type OfficeListExportActivityRpcItem = {
  kind: string;
  entry_id: string;
  applicant_id: string;
  first_name: string | null;
  last_name: string | null;
  occurred_at: string;
  actor_name: string | null;
  generated_filename: string | null;
  export_version: number | null;
  status: string | null;
  scope?: string | null;
  error_code: string | null;
  personalnummer: string | null;
  attempted_fields: string[] | null;
  documents_total: number | string | null;
  documents_succeeded: number | string | null;
  documents_failed: number | string | null;
  documents_reconciliation_required: number | string | null;
};

type OfficeListExportActivityRpcRow = {
  items: OfficeListExportActivityRpcItem[];
  total_count: number | string;
};

const ACTIVITY_LIST_GENERIC_ERROR_MESSAGE = "Failed to list office export activity";

class UnexpectedActivityShapeError extends Error {}

function toActivityItem(item: OfficeListExportActivityRpcItem): OfficeExportActivityItem {
  const base: OfficeExportActivityBase = {
    entryId: item.entry_id,
    applicantId: item.applicant_id,
    firstName: item.first_name,
    lastName: item.last_name,
    occurredAt: item.occurred_at,
    actorName: item.actor_name,
  };

  if (item.kind === "zip" && item.generated_filename !== null && item.export_version !== null) {
    return { ...base, kind: "zip", generatedFilename: item.generated_filename, exportVersion: item.export_version };
  }

  if (item.kind === "zvoove" && item.status !== null && ZVOOVE_EXPORT_ATTEMPT_STATUS_SET.has(item.status) && item.personalnummer !== null) {
    return {
      ...base,
      kind: "zvoove",
      status: item.status as ZvooveExportAttemptStatus,
      scope: parseZvooveExportAttemptScope(item.scope),
      errorCode: item.error_code,
      personalnummer: item.personalnummer,
      attemptedFields: item.attempted_fields ?? [],
      documents: {
        total: Number(item.documents_total ?? 0),
        succeeded: Number(item.documents_succeeded ?? 0),
        failed: Number(item.documents_failed ?? 0),
        reconciliationRequired: Number(item.documents_reconciliation_required ?? 0),
      },
    };
  }

  throw new UnexpectedActivityShapeError();
}

/**
 * One page of the global Exportverlauf — ZIP exports and Zvoove export
 * attempts combined, newest first — via office_list_export_activity
 * (SECURITY DEFINER, service_role-only, branch-filtered inside the
 * query). The RPC owns pagination and ordering across both history
 * types; this function only maps the response. Same posture as
 * listOfficeExportHistory above: any RPC failure, or any response that
 * doesn't match the RPC's guaranteed shape (including an unknown `kind`),
 * throws a generic error for app/office/error.tsx — never an empty list.
 */
export async function listOfficeExportActivity(
  officeBranch: Branch,
  page: number = DEFAULT_PAGE,
  pageSize: number = DEFAULT_PAGE_SIZE,
  search: string | null = null,
): Promise<OfficeExportActivityListResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_list_export_activity", {
    p_page: page,
    p_page_size: pageSize,
    p_office_branch: officeBranch,
    p_search: search,
  });

  if (error) {
    console.error("Failed to list office export activity", { code: error.code ?? "UNKNOWN" });
    throw new Error(ACTIVITY_LIST_GENERIC_ERROR_MESSAGE);
  }

  const rows = data as OfficeListExportActivityRpcRow[] | null;
  const row = rows?.length === 1 ? rows[0] : undefined;
  if (!row || !Array.isArray(row.items) || row.total_count === undefined || row.total_count === null) {
    console.error("Failed to list office export activity", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error(ACTIVITY_LIST_GENERIC_ERROR_MESSAGE);
  }

  let items: OfficeExportActivityItem[];
  try {
    items = row.items.map(toActivityItem);
  } catch (err) {
    if (!(err instanceof UnexpectedActivityShapeError)) throw err;
    console.error("Failed to list office export activity", { code: "UNEXPECTED_ITEM_SHAPE" });
    throw new Error(ACTIVITY_LIST_GENERIC_ERROR_MESSAGE);
  }

  return { items, totalCount: Number(row.total_count), page, pageSize };
}
