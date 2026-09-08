import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";
import type { Branch } from "@/lib/data/branches";

const GENERIC_ERROR_MESSAGE = "Failed to load office dashboard summary";

export type OfficeRecentlySubmittedItem = {
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  submittedAt: string;
  workflowStatus: OfficeWorkflowStatus | null;
};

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
  recentlySubmitted: OfficeRecentlySubmittedItem[];
  exportReadyApplicants: OfficeExportReadyItem[];
  exportedApplicants: OfficeExportedItem[];
};

type OfficeGetDashboardSummaryRpcRow = {
  count_new: number | string;
  count_missing_info_requested: number | string;
  count_supplied: number | string;
  count_export_ready: number | string;
  recently_submitted: unknown;
  export_ready_applicants: unknown;
  exported_applicants: unknown;
};

type RecentlySubmittedRpcShape = {
  applicant_id: string;
  first_name: string | null;
  last_name: string | null;
  submitted_at: string;
  workflow_status: OfficeWorkflowStatus | null;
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

function mapRecentlySubmitted(value: unknown): OfficeRecentlySubmittedItem[] {
  const rows = (value ?? []) as RecentlySubmittedRpcShape[];
  return rows.map((row) => ({
    applicantId: row.applicant_id,
    firstName: row.first_name,
    lastName: row.last_name,
    submittedAt: row.submitted_at,
    workflowStatus: row.workflow_status,
  }));
}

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
    recentlySubmitted: mapRecentlySubmitted(row.recently_submitted),
    exportReadyApplicants: mapExportReady(row.export_ready_applicants),
    exportedApplicants: mapExported(row.exported_applicants),
  };
}
