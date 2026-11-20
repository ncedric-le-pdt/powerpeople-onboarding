import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Branch } from "@/lib/data/branches";

export const ARCHIVE_PAGE_SIZE = 25;

export type ArchiveOutcomeFilter = "active" | "nicht_angetreten" | "manuell_erledigt";

export type ArchivedApplicantItem = {
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  email: string;
  branch: string;
  personalnummer: string | null;
  operationalOutcome: "active" | "nicht_angetreten" | "manuell_erledigt";
  exported: boolean;
  exportedAt: string | null;
  archivedAt: string;
  archiveSource: "auto_export" | "manual";
  retentionReviewDueAt: string;
  /** archived_waiting | due | handed_off | blocked_hold | blocked_export */
  retentionStatus: string;
  retentionHandedOffAt: string | null;
  archiveReason: string | null;
  reactivationCount: number;
  lastReactivationType: "restored" | "reactivated" | null;
};

export type ArchiveListParams = {
  search: string | null;
  outcome: ArchiveOutcomeFilter | null;
  page: number;
};

export type ArchiveState = {
  archivedAt: string;
  source: "auto_export" | "manual";
  reason: string | null;
  retentionStatus: string;
};

const OUTCOMES: readonly string[] = ["active", "nicht_angetreten", "manuell_erledigt"];

export function parseArchiveListParams(raw: Record<string, string | string[] | undefined>): ArchiveListParams {
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const search = first(raw.search)?.trim() || null;
  const outcomeRaw = first(raw.outcome);
  const outcome = outcomeRaw && OUTCOMES.includes(outcomeRaw) ? (outcomeRaw as ArchiveOutcomeFilter) : null;
  const pageRaw = Number.parseInt(first(raw.page) ?? "", 10);
  return { search, outcome, page: Number.isInteger(pageRaw) && pageRaw >= 1 ? pageRaw : 1 };
}

export function buildArchiveHref(params: ArchiveListParams, overrides: Partial<ArchiveListParams> = {}): string {
  const next = { ...params, ...overrides };
  const q = new URLSearchParams();
  if (next.search) q.set("search", next.search);
  if (next.outcome) q.set("outcome", next.outcome);
  if (next.page > 1) q.set("page", String(next.page));
  const s = q.toString();
  return s ? `/office/archive?${s}` : "/office/archive";
}

type ListRow = {
  items: {
    applicant_id: string;
    first_name: string | null;
    last_name: string | null;
    email: string;
    branch: string;
    personalnummer: string | null;
    operational_outcome: ArchivedApplicantItem["operationalOutcome"];
    exported: boolean;
    exported_at: string | null;
    archived_at: string;
    archive_source: ArchivedApplicantItem["archiveSource"];
    retention_review_due_at: string;
    retention_status: string;
    retention_handed_off_at: string | null;
    archive_reason: string | null;
    reactivation_count: number;
    last_reactivation_type: "restored" | "reactivated" | null;
  }[];
  total_count: number | string;
};

/** Branch-scoped archive list. Throws on infrastructure failure (never an empty-looking result). */
export async function listArchivedApplicants(
  officeBranch: Branch,
  params: ArchiveListParams,
): Promise<{ items: ArchivedApplicantItem[]; totalCount: number }> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_list_archived_applicants", {
    p_search: params.search,
    p_operational_outcome: params.outcome,
    p_page: params.page,
    p_page_size: ARCHIVE_PAGE_SIZE,
    p_office_branch: officeBranch,
  });
  if (error) {
    console.error("Failed to list archived applicants", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to list archived applicants");
  }
  const rows = data as ListRow[] | null;
  const row = rows?.length === 1 ? rows[0] : undefined;
  if (!row || !Array.isArray(row.items)) {
    console.error("Failed to list archived applicants", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to list archived applicants");
  }
  return {
    items: row.items.map((i) => ({
      applicantId: i.applicant_id,
      firstName: i.first_name,
      lastName: i.last_name,
      email: i.email,
      branch: i.branch,
      personalnummer: i.personalnummer,
      operationalOutcome: i.operational_outcome,
      exported: i.exported,
      exportedAt: i.exported_at,
      archivedAt: i.archived_at,
      archiveSource: i.archive_source,
      retentionReviewDueAt: i.retention_review_due_at,
      retentionStatus: i.retention_status,
      retentionHandedOffAt: i.retention_handed_off_at ?? null,
      archiveReason: i.archive_reason ?? null,
      reactivationCount: Number(i.reactivation_count ?? 0),
      lastReactivationType: i.last_reactivation_type ?? null,
    })),
    totalCount: Number(row.total_count),
  };
}

/** Archive state of one applicant within the Office branch, or null when not archived. */
export async function getArchiveState(applicantId: string, officeBranch: Branch): Promise<ArchiveState | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_archive_states", {
    p_applicant_ids: [applicantId],
    p_office_branch: officeBranch,
  });
  if (error) {
    console.error("Failed to load archive state", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to load archive state");
  }
  const row = (
    data as
      | { archived_at: string; archive_source: ArchiveState["source"]; archive_reason: string | null; retention_status: string }[]
      | null
  )?.[0];
  return row
    ? { archivedAt: row.archived_at, source: row.archive_source, reason: row.archive_reason ?? null, retentionStatus: row.retention_status }
    : null;
}

export type RestoreApplicantResult = "restored" | "not_archived" | "not_found";

export async function restoreApplicant(
  applicantId: string,
  officeUserId: string,
  officeBranch: Branch,
): Promise<RestoreApplicantResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_restore_applicant", {
    p_applicant_id: applicantId,
    p_office_user_id: officeUserId,
    p_office_branch: officeBranch,
  });
  if (error) {
    if (error.code === "P0002") return "not_found";
    console.error("Failed to restore applicant", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to restore applicant");
  }
  const outcome = (data as { outcome: string }[] | null)?.[0]?.outcome;
  if (outcome !== "restored" && outcome !== "not_archived") {
    console.error("Failed to restore applicant", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to restore applicant");
  }
  return outcome;
}

export type ArchiveApplicantResult = "archived" | "already_archived" | "export_in_flight" | "not_found";

export const ARCHIVE_REASON_MAX_LENGTH = 500;

/** Manual Archivieren. The reason is mandatory (audit); branch ownership is re-checked in the database. */
export async function archiveApplicant(
  applicantId: string,
  officeUserId: string,
  officeBranch: Branch,
  reason: string,
): Promise<ArchiveApplicantResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_archive_applicant", {
    p_applicant_id: applicantId,
    p_office_user_id: officeUserId,
    p_office_branch: officeBranch,
    p_reason: reason,
  });
  if (error) {
    if (error.code === "P0002") return "not_found";
    console.error("Failed to archive applicant", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to archive applicant");
  }
  const outcome = (data as { outcome: string }[] | null)?.[0]?.outcome;
  if (outcome !== "archived" && outcome !== "already_archived" && outcome !== "export_in_flight") {
    console.error("Failed to archive applicant", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to archive applicant");
  }
  return outcome;
}
