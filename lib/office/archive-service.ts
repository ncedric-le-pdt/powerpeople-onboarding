import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Branch } from "@/lib/data/branches";

export const ARCHIVE_PAGE_SIZE = 25;

export type ArchiveOutcomeFilter = "active" | "nicht_angetreten" | "manuell_erledigt";

export type ArchiveView = "archive" | "retention" | "deletion_review";

/** One unresolved item (document issue or answered information request) of an archived applicant. */
export type ArchiveOpenIssue = {
  source: "document" | "information_request";
  documentType: string | null;
  state: string;
  reason: string;
  since: string | null;
};

export type RetentionReviewStatus = "none" | "open" | "resolved" | "closed_by_restore";

/** A closed retention review (history), including reviews of earlier archive periods. */
export type RetentionReviewHistoryItem = {
  periodArchivedAt: string;
  status: "resolved" | "closed_by_restore";
  openedAt: string;
  resolvedAt: string | null;
  resolutionKind: "office" | "system" | null;
  resolvedByName: string | null;
  note: string | null;
  /** What was unresolved when the review was opened / closed. */
  issues: { source: "document" | "information_request"; documentType: string | null; reason: string }[];
};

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
  lifecycleStage: LifecycleStage;
  inactivityDays: number;
  /** Inactivity that preceded the archive and counts toward the archive period: max(0, inactivity - 5). */
  creditedArchiveDays: number;
  /** max(0, 35 - inactivity): days left in Archiv before Aufbewahrung or Löschprüfung. */
  remainingArchiveDays: number;
  archiveSource: "auto_export" | "manual";
  retentionReviewDueAt: string;
  /** archived_waiting | due | handed_off | blocked_hold | blocked_export */
  retentionStatus: string;
  retentionHandedOffAt: string | null;
  archiveReason: string | null;
  reactivationCount: number;
  lastReactivationType: "restored" | "reactivated" | null;
  daysArchived: number;
  /** Persisted retention handoff of the current archive period (ready_for_review | blocked_hold | blocked_export) or null. */
  handoffStatus: string | null;
  handoffAssessedAt: string | null;
  activeHolds: number;
  openIssues: ArchiveOpenIssue[];
  /** Review of the CURRENT archive period: open (also live, before the job persisted it) | resolved | none. */
  reviewStatus: RetentionReviewStatus;
  reviewHistory: RetentionReviewHistoryItem[];
};

export type ArchiveListParams = {
  search: string | null;
  outcome: ArchiveOutcomeFilter | null;
  page: number;
  view: ArchiveView;
};

export type LifecycleStage = "archive" | "retention" | "deletion_review";

export type ArchiveState = {
  lifecycleStage: LifecycleStage;
  /** Days of continuous inactivity counted from the stored inactivity start, and the archive time left (0 once past 35). */
  inactivityDays: number;
  creditedArchiveDays: number;
  remainingArchiveDays: number;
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
  const viewRaw = first(raw.view);
  const view: ArchiveView = viewRaw === "retention" || viewRaw === "deletion_review" ? viewRaw : "archive";
  return { search, outcome, page: Number.isInteger(pageRaw) && pageRaw >= 1 ? pageRaw : 1, view };
}

export const OFFICE_ARCHIVE_PATH = "/office/archive";

/** `basePath` defaults to the Office page; the Lohn Archiv passes its own path and keeps every other rule. */
export function buildArchiveHref(
  params: ArchiveListParams,
  overrides: Partial<ArchiveListParams> = {},
  basePath: string = OFFICE_ARCHIVE_PATH,
): string {
  const next = { ...params, ...overrides };
  const q = new URLSearchParams();
  if (next.search) q.set("search", next.search);
  if (next.outcome) q.set("outcome", next.outcome);
  if (next.view !== "archive") q.set("view", next.view);
  if (next.page > 1) q.set("page", String(next.page));
  const s = q.toString();
  return s ? `${basePath}?${s}` : basePath;
}

export type ArchiveListRow = ListRow["items"][number];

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
    lifecycle_stage: LifecycleStage;
    inactivity_days: number | string;
    credited_archive_days: number | string;
    remaining_archive_days: number | string;
    archive_source: ArchivedApplicantItem["archiveSource"];
    retention_review_due_at: string;
    retention_status: string;
    retention_handed_off_at: string | null;
    archive_reason: string | null;
    reactivation_count: number;
    last_reactivation_type: "restored" | "reactivated" | null;
    days_archived: number;
    handoff_status: string | null;
    handoff_assessed_at: string | null;
    active_holds: number | string | null;
    open_issues: {
      source: ArchiveOpenIssue["source"];
      document_type: string | null;
      state: string;
      reason: string;
      since: string | null;
    }[];
    review_status: RetentionReviewStatus;
    review_history: {
      period_archived_at: string;
      status: RetentionReviewHistoryItem["status"];
      opened_at: string;
      resolved_at: string | null;
      resolution_kind: "office" | "system" | null;
      resolved_by_name: string | null;
      note: string | null;
      issues: { source: ArchiveOpenIssue["source"]; document_type: string | null; reason: string }[] | null;
    }[];
  }[];
  total_count: number | string;
};

/** Database list item (snake_case jsonb) -> display model. Shared by the Office and the Lohn archive reads. */
export function toArchivedApplicantItem(i: ArchiveListRow): ArchivedApplicantItem {
  return {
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
    lifecycleStage: i.lifecycle_stage,
    inactivityDays: Number(i.inactivity_days ?? 0),
    creditedArchiveDays: Number(i.credited_archive_days ?? 0),
    remainingArchiveDays: Number(i.remaining_archive_days ?? 0),
    archiveSource: i.archive_source,
    retentionReviewDueAt: i.retention_review_due_at,
    retentionStatus: i.retention_status,
    retentionHandedOffAt: i.retention_handed_off_at ?? null,
    archiveReason: i.archive_reason ?? null,
    reactivationCount: Number(i.reactivation_count ?? 0),
    lastReactivationType: i.last_reactivation_type ?? null,
    daysArchived: Number(i.days_archived ?? 0),
    handoffStatus: i.handoff_status ?? null,
    handoffAssessedAt: i.handoff_assessed_at ?? null,
    activeHolds: Number(i.active_holds ?? 0),
    openIssues: (i.open_issues ?? []).map((o) => ({
      source: o.source,
      documentType: o.document_type ?? null,
      state: o.state,
      reason: o.reason,
      since: o.since ?? null,
    })),
    reviewStatus: i.review_status ?? "none",
    reviewHistory: (i.review_history ?? []).map((r) => ({
      periodArchivedAt: r.period_archived_at,
      status: r.status,
      openedAt: r.opened_at,
      resolvedAt: r.resolved_at ?? null,
      resolutionKind: r.resolution_kind ?? null,
      resolvedByName: r.resolved_by_name ?? null,
      note: r.note ?? null,
      issues: (r.issues ?? []).map((o) => ({ source: o.source, documentType: o.document_type ?? null, reason: o.reason })),
    })),
  };
}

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
    p_view: params.view,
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
    items: row.items.map(toArchivedApplicantItem),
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
      | {
          archived_at: string;
          archive_source: ArchiveState["source"];
          archive_reason: string | null;
          retention_status: string;
          lifecycle_stage: LifecycleStage;
          inactivity_days: number | string;
          credited_archive_days: number | string;
          remaining_archive_days: number | string;
        }[]
      | null
  )?.[0];
  return row
    ? {
        lifecycleStage: row.lifecycle_stage,
        inactivityDays: Number(row.inactivity_days),
        creditedArchiveDays: Number(row.credited_archive_days),
        remainingArchiveDays: Number(row.remaining_archive_days),
        archivedAt: row.archived_at, source: row.archive_source, reason: row.archive_reason ?? null, retentionStatus: row.retention_status }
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

export type ArchiveOverview = { archiveTotal: number; retentionTotal: number; deletionReviewTotal: number };

/**
 * The three Archive count boxes (Archiv, Retention, Löschprüfung). Same database scope as the tables, so a box equals the number of rows its
 * table lists for the same search / outcome filter. Called without filters it is the sidebar badge source.
 */
export async function getArchiveOverview(
  officeBranch: Branch,
  filters: { search: string | null; outcome: ArchiveOutcomeFilter | null } = { search: null, outcome: null },
): Promise<ArchiveOverview> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_archive_overview", {
    p_office_branch: officeBranch,
    p_search: filters.search,
    p_operational_outcome: filters.outcome,
  });
  if (error) {
    console.error("Failed to load archive overview", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to load archive overview");
  }
  const row = (
    data as { archive_total: number | string; retention_total: number | string; deletion_review_total: number | string }[] | null
  )?.[0];
  if (!row) {
    console.error("Failed to load archive overview", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to load archive overview");
  }
  return {
    archiveTotal: Number(row.archive_total),
    retentionTotal: Number(row.retention_total),
    deletionReviewTotal: Number(row.deletion_review_total),
  };
}

export type ResolveRetentionReviewResult = "resolved" | "already_resolved" | "not_outstanding" | "not_archived" | "not_found";

export const RETENTION_NOTE_MAX_LENGTH = 500;

/** "Prüfung abschließen": an explicit recorded Office decision. Never authorizes deletion. */
export async function resolveRetentionReview(
  applicantId: string,
  officeUserId: string,
  officeBranch: Branch,
  note: string,
): Promise<ResolveRetentionReviewResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_resolve_retention_review", {
    p_applicant_id: applicantId,
    p_office_user_id: officeUserId,
    p_office_branch: officeBranch,
    p_note: note,
  });
  if (error) {
    if (error.code === "P0002") return "not_found";
    console.error("Failed to resolve retention review", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to resolve retention review");
  }
  const outcome = (data as { outcome: string }[] | null)?.[0]?.outcome;
  if (outcome !== "resolved" && outcome !== "already_resolved" && outcome !== "not_outstanding" && outcome !== "not_archived") {
    console.error("Failed to resolve retention review", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to resolve retention review");
  }
  return outcome;
}
