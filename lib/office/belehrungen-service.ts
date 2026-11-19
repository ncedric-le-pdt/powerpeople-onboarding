import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Branch } from "@/lib/data/branches";
import {
  BELEHRUNGEN_PAGE_SIZE,
  type BelehrungenCounts,
  type BelehrungenView,
  type OfficeBelehrungEmployee,
  type OfficeBelehrungProgress,
  type OfficeBelehrungListItem,
  type OfficeBelehrungListResult,
} from "@/lib/office/belehrungen-types";

// Row-level data comes exclusively from the three SECURITY DEFINER,
// service_role-only RPCs added in 20261102090000_belehrungen_module_
// foundation.sql; each re-enforces the branch scope itself. Like every
// other Office service, a failed load throws a generic Error for
// app/office/error.tsx — it is never turned into zero counts or an
// empty list, which would look like "nothing exported".

type SummaryRow = {
  count_exportiert: number | string;
  count_geschickt: number | string;
  count_noch_offen: number | string;
  count_abgegeben: number | string;
};

type ListRpcItem = {
  applicant_id: string;
  first_name: string | null;
  last_name: string | null;
  personalnummer: string;
  exported_at: string;
  cycle_status: OfficeBelehrungListItem["cycleStatus"];
  invited_at: string | null;
  folgebelehrung_completed_at: string | null;
  sicherheitsbelehrung_completed_at: string | null;
  submitted_at: string | null;
  next_renewal_due_on: string | null;
  is_historical: boolean;
};

type ListRow = { items: ListRpcItem[]; total_count: number | string };

type EmployeeRow = {
  applicant_id: string;
  first_name: string | null;
  last_name: string | null;
  personalnummer: string;
  email: string | null;
  phone: string | null;
};

export async function getOfficeBelehrungenCounts(officeBranch: Branch): Promise<BelehrungenCounts> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_belehrungen_summary", {
    p_office_branch: officeBranch,
  });

  const rows = data as SummaryRow[] | null;
  const row = rows?.length === 1 ? rows[0] : undefined;
  if (error || !row) {
    console.error("Failed to load Belehrungen summary", { code: error?.code ?? "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to load Belehrungen summary");
  }

  return {
    exportiert: Number(row.count_exportiert),
    geschickt: Number(row.count_geschickt),
    noch_offen: Number(row.count_noch_offen),
    abgegeben: Number(row.count_abgegeben),
  };
}

export async function listOfficeBelehrungen(
  officeBranch: Branch,
  view: BelehrungenView,
  page: number,
): Promise<OfficeBelehrungListResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_list_belehrungen", {
    p_view: view,
    p_page: page,
    p_page_size: BELEHRUNGEN_PAGE_SIZE,
    p_office_branch: officeBranch,
  });

  const rows = data as ListRow[] | null;
  const row = rows?.length === 1 ? rows[0] : undefined;
  if (error || !row || !Array.isArray(row.items) || row.total_count == null) {
    console.error("Failed to list Belehrungen", { code: error?.code ?? "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to list Belehrungen");
  }

  return {
    items: row.items.map((item) => ({
      applicantId: item.applicant_id,
      firstName: item.first_name,
      lastName: item.last_name,
      personalnummer: item.personalnummer,
      exportedAt: item.exported_at,
      cycleStatus: item.cycle_status,
      invitedAt: item.invited_at,
      folgebelehrungCompletedAt: item.folgebelehrung_completed_at,
      sicherheitsbelehrungCompletedAt: item.sicherheitsbelehrung_completed_at,
      submittedAt: item.submitted_at,
      nextRenewalDueOn: item.next_renewal_due_on,
      isHistorical: item.is_historical !== false,
    })),
    totalCount: Number(row.total_count),
    page,
    pageSize: BELEHRUNGEN_PAGE_SIZE,
  };
}

/**
 * The simplified employee record (name, Personalnummer, email, phone).
 * Returns null — rendered as a real 404 — for an unknown applicant,
 * another branch's applicant and an applicant without a confirmed
 * Zvoove export alike (the RPC answers all three with the same P0002).
 * Any other failure throws.
 */
export async function getOfficeBelehrungEmployee(
  applicantId: string,
  officeBranch: Branch,
): Promise<OfficeBelehrungEmployee | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_belehrung_employee", {
    p_applicant_id: applicantId,
    p_office_branch: officeBranch,
  });

  if (error?.code === "P0002") {
    return null;
  }

  const rows = data as EmployeeRow[] | null;
  const row = rows?.length === 1 ? rows[0] : undefined;
  if (error || !row) {
    console.error("Failed to load Belehrungen employee", { code: error?.code ?? "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to load Belehrungen employee");
  }

  return {
    applicantId: row.applicant_id,
    firstName: row.first_name,
    lastName: row.last_name,
    personalnummer: row.personalnummer,
    email: row.email,
    phone: row.phone,
  };
}

type ProgressStageRow = {
  stage: "sicherheit" | "folgebelehrung";
  video_version: number;
  question_set_version: number;
  video_started_at: string | null;
  video_ended_at: string | null;
  passed_at: string | null;
  attempt_count: number;
  renewal_due_on: string | null;
};

type ProgressRow = {
  cycle_status: OfficeBelehrungProgress["cycleStatus"];
  submitted_at?: string | null;
  stages: ProgressStageRow[];
  submission: { submitted_at: string; confirmation_text_version: string } | null;
};

/** Completion record for the Office detail page. Branch-scoped in the RPC; null = same 404 as the detail. */
export async function getOfficeBelehrungProgress(
  applicantId: string,
  officeBranch: Branch,
): Promise<OfficeBelehrungProgress | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_belehrung_progress", {
    p_applicant_id: applicantId,
    p_office_branch: officeBranch,
  });

  if (error?.code === "P0002") {
    return null;
  }

  const row = data as ProgressRow | null;
  if (error || !row || !Array.isArray(row.stages)) {
    console.error("Failed to load Belehrungen progress", { code: error?.code ?? "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to load Belehrungen progress");
  }

  return {
    cycleStatus: row.cycle_status,
    submittedAt: row.submission?.submitted_at ?? row.submitted_at ?? null,
    confirmationTextVersion: row.submission?.confirmation_text_version ?? null,
    stages: row.stages.map((s) => ({
      stage: s.stage,
      videoVersion: s.video_version,
      questionSetVersion: s.question_set_version,
      videoStartedAt: s.video_started_at,
      videoEndedAt: s.video_ended_at,
      passedAt: s.passed_at,
      attemptCount: s.attempt_count,
      renewalDueOn: s.renewal_due_on,
    })),
  };
}

/** Why the automatic first invitation cannot (or can no longer) handle a new employee. Closed vocabulary. */
export type AutomaticInvitationExceptionReason =
  | "no_verified_link"
  | "partial_export_only"
  | "missing_email"
  | "invalid_email"
  | "send_failed_exhausted";

export type AutomaticInvitationException = {
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  reason: AutomaticInvitationExceptionReason;
  failedAttempts: number;
  firstExportAt: string;
};

const EXCEPTION_REASONS: readonly string[] = [
  "no_verified_link",
  "partial_export_only",
  "missing_email",
  "invalid_email",
  "send_failed_exhausted",
];

type ExceptionRpcItem = {
  applicant_id: string;
  first_name: string | null;
  last_name: string | null;
  reason: string;
  failed_attempts: number;
  first_export_at: string;
};

/** New employees the automatic first invitation skipped, with an actionable reason. Branch-scoped, read-only. */
export async function listAutomaticInvitationExceptions(
  officeUserId: string,
  branch: Branch,
): Promise<AutomaticInvitationException[]> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_list_belehrung_automatic_exceptions", {
    p_office_user_id: officeUserId,
    p_office_branch: branch,
  });
  if (error || !Array.isArray(data)) {
    console.error("Failed to list automatic Belehrung exceptions", { code: error?.code ?? "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to list automatic Belehrung exceptions");
  }
  return (data as ExceptionRpcItem[])
    .filter((item) => EXCEPTION_REASONS.includes(item.reason))
    .map((item) => ({
      applicantId: item.applicant_id,
      firstName: item.first_name,
      lastName: item.last_name,
      reason: item.reason as AutomaticInvitationExceptionReason,
      failedAttempts: Number(item.failed_attempts),
      firstExportAt: item.first_export_at,
    }));
}
