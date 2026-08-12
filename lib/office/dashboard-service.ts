import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";

const GENERIC_ERROR_MESSAGE = "Failed to load office dashboard summary";

export type OfficeAttentionReason =
  | "document_rejected"
  | "clarification_required"
  | "applicant_corrected"
  | "submitted";

export type OfficeAttentionItem = {
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  reason: OfficeAttentionReason;
  occurredAt: string;
  /** Only populated for reason === "document_rejected". */
  documentType: string | null;
  /** Rejection reason for document_rejected, clarification reason for clarification_required, otherwise null. */
  detail: string | null;
};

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

export type OfficeDashboardCounts = {
  submitted: number;
  inReview: number;
  clarificationRequired: number;
  applicantCorrected: number;
  approved: number;
  exportReady: number;
};

export type OfficeDashboardSummary = {
  counts: OfficeDashboardCounts;
  attentionItems: OfficeAttentionItem[];
  recentlySubmitted: OfficeRecentlySubmittedItem[];
  exportReadyApplicants: OfficeExportReadyItem[];
};

type OfficeGetDashboardSummaryRpcRow = {
  count_submitted: number | string;
  count_in_review: number | string;
  count_clarification_required: number | string;
  count_applicant_corrected: number | string;
  count_approved: number | string;
  count_export_ready: number | string;
  attention_items: unknown;
  recently_submitted: unknown;
  export_ready_applicants: unknown;
};

type AttentionItemRpcShape = {
  applicant_id: string;
  first_name: string | null;
  last_name: string | null;
  reason: OfficeAttentionReason;
  occurred_at: string;
  document_type: string | null;
  detail: string | null;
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

function mapAttentionItems(value: unknown): OfficeAttentionItem[] {
  const rows = (value ?? []) as AttentionItemRpcShape[];
  return rows.map((row) => ({
    applicantId: row.applicant_id,
    firstName: row.first_name,
    lastName: row.last_name,
    reason: row.reason,
    occurredAt: row.occurred_at,
    documentType: row.document_type,
    detail: row.detail,
  }));
}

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

/**
 * Loads the full Office dashboard overview via office_get_dashboard_summary
 * (SECURITY DEFINER, service_role-only, Ticket 5.13.5) — one round trip,
 * one function, no client-side aggregation anywhere. Throws a generic
 * Error on any RPC/infrastructure failure or a response that doesn't
 * match the RPC's guaranteed one-row shape — exactly like
 * listOfficeApplicants(), never silently returned as all-zero counts or
 * empty sections. A failed load must surface via the existing
 * app/office/error.tsx boundary, not render a dashboard that looks
 * quiet when it's actually broken.
 */
export async function getOfficeDashboardSummary(): Promise<OfficeDashboardSummary> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_dashboard_summary");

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
      submitted: Number(row.count_submitted),
      inReview: Number(row.count_in_review),
      clarificationRequired: Number(row.count_clarification_required),
      applicantCorrected: Number(row.count_applicant_corrected),
      approved: Number(row.count_approved),
      exportReady: Number(row.count_export_ready),
    },
    attentionItems: mapAttentionItems(row.attention_items),
    recentlySubmitted: mapRecentlySubmitted(row.recently_submitted),
    exportReadyApplicants: mapExportReady(row.export_ready_applicants),
  };
}
