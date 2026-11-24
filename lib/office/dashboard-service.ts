import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";
import { listOfficeApplicants, type OfficeApplicantListItem } from "@/lib/office/applicants-list-service";
import type { Branch } from "@/lib/data/branches";

const GENERIC_ERROR_MESSAGE = "Failed to load office dashboard summary";

export type OfficeExportReadyItem = {
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  exportReadyAt: string;
};

export type OfficeExportedItem = {
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  exportedAt: string;
};

export type OfficeDashboardCounts = {
  new: number;
  missingInfoRequested: number;
  supplied: number;
  exportReady: number;
};

export type OfficeDashboardSummary = {
  counts: OfficeDashboardCounts;
  exportReadyApplicants: OfficeExportReadyItem[];
  exportedApplicants: OfficeExportedItem[];
};

type OfficeGetDashboardSummaryRpcRow = {
  count_new: number | string;
  count_missing_info_requested: number | string;
  count_supplied: number | string;
  count_export_ready: number | string;
  export_ready_applicants: unknown;
  exported_applicants: unknown;
};

type ExportReadyRpcShape = {
  applicant_id: string;
  first_name: string | null;
  last_name: string | null;
  export_ready_at: string;
};

type ExportedRpcShape = {
  applicant_id: string;
  first_name: string | null;
  last_name: string | null;
  exported_at: string;
};

function mapExportReady(value: unknown): OfficeExportReadyItem[] {
  const rows = (value ?? []) as ExportReadyRpcShape[];
  return rows.map((row) => ({
    applicantId: row.applicant_id,
    firstName: row.first_name,
    lastName: row.last_name,
    exportReadyAt: row.export_ready_at,
  }));
}

function mapExported(value: unknown): OfficeExportedItem[] {
  const rows = (value ?? []) as ExportedRpcShape[];
  return rows.map((row) => ({
    applicantId: row.applicant_id,
    firstName: row.first_name,
    lastName: row.last_name,
    exportedAt: row.exported_at,
  }));
}

/**
 * Loads the full Office dashboard overview via office_get_dashboard_summary
 * (SECURITY DEFINER, service_role-only) — one round trip, one function, no
 * client-side aggregation anywhere. Throws a generic Error on any
 * RPC/infrastructure failure or a response that doesn't match the RPC's
 * guaranteed one-row shape — exactly like listOfficeApplicants(), never
 * silently returned as all-zero counts or empty sections. A failed load
 * must surface via the existing app/office/error.tsx boundary, not render
 * a dashboard that looks quiet when it's actually broken.
 *
 * counts.missingInfoRequested and counts.supplied are returned separately
 * — the "In Nachreichung" KPI card combines them for display only
 * (components/office/dashboard-kpi-cards.tsx); the two underlying
 * workflow statuses are never merged at the database level.
 */
export async function getOfficeDashboardSummary(officeBranch: Branch): Promise<OfficeDashboardSummary> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_dashboard_summary", {
    p_office_branch: officeBranch,
  });

  if (error) {
    console.error("Failed to load office dashboard summary", { code: error.code ?? "UNKNOWN" });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  const rows = data as OfficeGetDashboardSummaryRpcRow[] | null;
  const row = rows?.length === 1 ? rows[0] : undefined;
  if (!row) {
    console.error("Failed to load office dashboard summary", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  return {
    counts: {
      new: Number(row.count_new),
      missingInfoRequested: Number(row.count_missing_info_requested),
      supplied: Number(row.count_supplied),
      exportReady: Number(row.count_export_ready),
    },
    exportReadyApplicants: mapExportReady(row.export_ready_applicants),
    exportedApplicants: mapExported(row.exported_applicants),
  };
}

const DASHBOARD_SECTION_LIMIT = 10;

/**
 * The dashboard's "Neu eingereicht" list: the most recently active
 * applicants whose workflow status is "new" — the very set the "Neu" KPI
 * card counts and links to, so the section can never contain another
 * status (the summary RPC's recently_submitted list mixes all statuses
 * and is no longer used for this). Same branch-scoped list RPC and
 * default order as the Bewerber:innen list.
 */
export async function listOfficeDashboardNewApplicants(officeBranch: Branch): Promise<OfficeApplicantListItem[]> {
  const result = await listOfficeApplicants(officeBranch, {
    workflowStatus: ["new"],
    page: 1,
    pageSize: DASHBOARD_SECTION_LIMIT,
  });
  return result.items;
}

export type OfficeDocumentUpdateState = "missing" | "waiting" | "submitted";

/** Why a document is on the Aktualisierung queue. */
export type OfficeDocumentUpdateReason = "missing" | "requested" | "rejected_by_office" | "rejected_by_lohn" | "review";

export type OfficeDocumentUpdateDocument = {
  requirementId: string;
  documentType: string;
  state: OfficeDocumentUpdateState;
  reason: OfficeDocumentUpdateReason;
  notificationFailed: boolean;
  since: string | null;
};

export type OfficeDocumentUpdateItem = {
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  needsReview: boolean;
  notificationFailed: boolean;
  lastActivityAt: string | null;
  /** True when a zvoove export of the applicant succeeded (also true for already exported applicants). */
  exported: boolean;
  documents: OfficeDocumentUpdateDocument[];
  /** Set only when Office manually put the applicant into In Nachreichung / Nachgereicht via the workflow card. */
  manualWorkflowStatus: Extract<OfficeWorkflowStatus, "missing_info_requested" | "supplied"> | null;
  /** Applicant answers to Office information requests that Office has not resolved yet, newest first. */
  informationResponses: OfficeInformationResponseUpdate[];
  /** Lifecycle location of the applicant: null = active (Bewerber:innen), otherwise archive | retention | deletion_review. */
  lifecycleStage: "archive" | "retention" | "deletion_review" | null;
};

export type OfficeInformationResponseUpdate = {
  requestId: string;
  answeredAt: string;
};

type DocumentUpdateQueueRpcRow = {
  applicant_id: string;
  first_name: string | null;
  last_name: string | null;
  needs_review: boolean;
  notification_failed: boolean;
  last_activity_at: string | null;
  documents: {
    requirement_id: string;
    document_type: string;
    state: OfficeDocumentUpdateState;
    reason: OfficeDocumentUpdateReason;
    notification_failed: boolean;
    since: string | null;
  }[];
  workflow_status: "missing_info_requested" | "supplied" | null;
  information_responses: { request_id: string; answered_at: string }[] | null;
  exported: boolean | null;
  lifecycle_stage: "archive" | "retention" | "deletion_review" | null;
};

/**
 * The "Aktualisierung" work queue: one item per applicant with a document
 * in Nachreichung ("waiting") or freshly re-uploaded and awaiting review
 * ("submitted"), derived entirely from persisted document/reminder rows by
 * office_get_document_update_queue (SECURITY DEFINER, service_role-only,
 * branch passed in from the Office session). Independent of the applicant
 * workflow status. Throws a generic Error on any failure, like
 * getOfficeDashboardSummary — a broken queue must not look empty.
 */
export async function getOfficeDocumentUpdateQueue(officeBranch: Branch, search: string | null = null): Promise<OfficeDocumentUpdateItem[]> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_document_update_queue", {
    p_office_branch: officeBranch,
    p_search: search,
  });

  if (error) {
    console.error("Failed to load office document update queue", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to load office document update queue");
  }

  return ((data ?? []) as DocumentUpdateQueueRpcRow[]).map((row) => ({
    applicantId: row.applicant_id,
    firstName: row.first_name,
    lastName: row.last_name,
    needsReview: row.needs_review,
    notificationFailed: row.notification_failed,
    lastActivityAt: row.last_activity_at,
    exported: row.exported === true,
    lifecycleStage: row.lifecycle_stage ?? null,
    manualWorkflowStatus: row.workflow_status,
    informationResponses: (row.information_responses ?? []).map((r) => ({
      requestId: r.request_id,
      answeredAt: r.answered_at,
    })),
    documents: row.documents.map((d) => ({
      requirementId: d.requirement_id,
      documentType: d.document_type,
      state: d.state,
      reason: d.reason,
      notificationFailed: d.notification_failed,
      since: d.since,
    })),
  }));
}
