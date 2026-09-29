import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Branch } from "@/lib/data/branches";

import type { InvitationCategory, OfficeInvitationListParams } from "@/lib/office/invitation-list-params";

export type OfficeInvitationListItem = {
  inboundCandidateId: string;
  zvooveResourceId: string;
  zvooveOfficeId: number | null;
  inboundStatus: string;
  inboundErrorCode: string | null;
  inboundAttemptCount: number;
  inboundLastAttemptedAt: string | null;
  discoveredAt: string;
  applicantId: string | null;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  applicantStatus: string | null;
  applicantCurrentStep: number | null;
  personalnummer: string | null;
  invitationStatus: string | null;
  invitationErrorCode: string | null;
  invitationAttemptCount: number | null;
  invitationLastAttemptedAt: string | null;
  invitationSentAt: string | null;
  latestAttemptStatus: string | null;
  latestAttemptErrorCode: string | null;
  latestAttemptAt: string | null;
  correctedEmail: string | null;
  correctedAt: string | null;
  /** office_users.full_name, resolved by the RPC — never a raw id. */
  correctedByName: string | null;
  category: InvitationCategory;
};

export type OfficeInvitationListResult = {
  items: OfficeInvitationListItem[];
  totalCount: number;
  page: number;
  pageSize: number;
};

type RpcItem = {
  inbound_candidate_id: string;
  zvoove_resource_id: string;
  zvoove_office_id: number | null;
  inbound_status: string;
  inbound_error_code: string | null;
  inbound_attempt_count: number;
  inbound_last_attempted_at: string | null;
  discovered_at: string;
  applicant_id: string | null;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  applicant_status: string | null;
  applicant_current_step: number | null;
  personalnummer: string | null;
  invitation_status: string | null;
  invitation_error_code: string | null;
  invitation_attempt_count: number | null;
  invitation_last_attempted_at: string | null;
  invitation_sent_at: string | null;
  latest_attempt_status: string | null;
  latest_attempt_error_code: string | null;
  latest_attempt_at: string | null;
  corrected_email: string | null;
  corrected_at: string | null;
  corrected_by_name: string | null;
  category: InvitationCategory;
};

type RpcRow = { items: RpcItem[]; total_count: number | string };

export const INVITATION_PAGE_SIZE = 25;
const LIST_GENERIC_ERROR_MESSAGE = "Failed to list office invitations";

/**
 * One branch-scoped page of the Einladungen list via
 * office_list_zvoove_invitations (SECURITY DEFINER, service_role-only),
 * newest discovered candidate first. Throws on any RPC failure or an
 * unexpected response shape so the page surfaces app/office/error.tsx —
 * never an empty list that would look like "nothing happened".
 */
export async function listOfficeInvitations(
  officeBranch: Branch,
  params: OfficeInvitationListParams,
  pageSize: number = INVITATION_PAGE_SIZE,
): Promise<OfficeInvitationListResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_list_zvoove_invitations", {
    p_search: params.search,
    p_category: params.category,
    p_page: params.page,
    p_page_size: pageSize,
    p_office_branch: officeBranch,
  });

  if (error) {
    console.error("Failed to list office invitations", { code: error.code ?? "UNKNOWN" });
    throw new Error(LIST_GENERIC_ERROR_MESSAGE);
  }

  const rows = data as RpcRow[] | null;
  const row = rows?.length === 1 ? rows[0] : undefined;
  if (!row || !Array.isArray(row.items) || row.total_count === undefined || row.total_count === null) {
    console.error("Failed to list office invitations", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error(LIST_GENERIC_ERROR_MESSAGE);
  }

  return {
    items: row.items.map((item) => ({
      inboundCandidateId: item.inbound_candidate_id,
      zvooveResourceId: item.zvoove_resource_id,
      zvooveOfficeId: item.zvoove_office_id,
      inboundStatus: item.inbound_status,
      inboundErrorCode: item.inbound_error_code,
      inboundAttemptCount: item.inbound_attempt_count,
      inboundLastAttemptedAt: item.inbound_last_attempted_at,
      discoveredAt: item.discovered_at,
      applicantId: item.applicant_id,
      firstName: item.first_name,
      lastName: item.last_name,
      email: item.email,
      applicantStatus: item.applicant_status,
      applicantCurrentStep: item.applicant_current_step,
      personalnummer: item.personalnummer,
      invitationStatus: item.invitation_status,
      invitationErrorCode: item.invitation_error_code,
      invitationAttemptCount: item.invitation_attempt_count,
      invitationLastAttemptedAt: item.invitation_last_attempted_at,
      invitationSentAt: item.invitation_sent_at,
      latestAttemptStatus: item.latest_attempt_status,
      latestAttemptErrorCode: item.latest_attempt_error_code,
      latestAttemptAt: item.latest_attempt_at,
      correctedEmail: item.corrected_email,
      correctedAt: item.corrected_at,
      correctedByName: item.corrected_by_name,
      category: item.category,
    })),
    totalCount: Number(row.total_count),
    page: params.page,
    pageSize,
  };
}

export type CorrectEmailRpcOutcome = "recorded" | "email_in_use" | "not_correctable" | "not_found";

/**
 * Records an Office email correction for one email_missing candidate via
 * office_correct_zvoove_inbound_email. The email is already validated
 * and normalized by the caller; the RPC re-validates and re-normalizes
 * on its own. Throws on infrastructure failure. Never logs the email.
 */
export async function recordInboundEmailCorrection(
  inboundCandidateId: string,
  normalizedEmail: string,
  officeUserId: string,
  officeBranch: Branch,
): Promise<CorrectEmailRpcOutcome> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_correct_zvoove_inbound_email", {
    p_inbound_candidate_id: inboundCandidateId,
    p_email: normalizedEmail,
    p_office_user_id: officeUserId,
    p_office_branch: officeBranch,
  });

  if (error) {
    if (error.code === "P0002") {
      return "not_found";
    }
    console.error("Failed to record inbound email correction", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to record inbound email correction");
  }

  const outcome = (data as { outcome: string }[] | null)?.[0]?.outcome;
  if (outcome === "recorded" || outcome === "email_in_use" || outcome === "not_correctable") {
    return outcome;
  }

  console.error("Failed to record inbound email correction", { code: "UNEXPECTED_RESPONSE_SHAPE" });
  throw new Error("Failed to record inbound email correction");
}
