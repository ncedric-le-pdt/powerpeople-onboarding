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
  /** Which kind the newest correction was: import-time override or applicant email correction. */
  correctionKind: "inbound_missing_email" | "applicant_email" | null;
  /** Someone already opened the onboarding (a link was used) or progressed past step 1. */
  onboardingStarted: boolean;
  /** The applicant email was corrected after the invitation had been sent to the previous address. */
  emailCorrectedAfterSent: boolean;
  /** Why discovery held the candidate for review (awaiting_release rows only). */
  stagedReason: "bootstrap" | "continuity_gap" | "legacy_path" | null;
  /** Zvoove's entry date for the candidate — informational only. */
  zvooveEntryDate: string | null;
  /** Office marked this applicant's onboarding as not required. */
  onboardingNotRequired: boolean;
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
  correction_kind: "inbound_missing_email" | "applicant_email" | null;
  onboarding_started: boolean | null;
  email_corrected_after_sent: boolean | null;
  staged_reason: "bootstrap" | "continuity_gap" | "legacy_path" | null;
  zvoove_entry_date: string | null;
  onboarding_not_required: boolean | null;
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
    // "all" is the RPC's NULL (no suppression filter).
    p_onboarding_view: params.view === "all" ? null : params.view,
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
      correctionKind: item.correction_kind ?? null,
      onboardingStarted: item.onboarding_started === true,
      emailCorrectedAfterSent: item.email_corrected_after_sent === true,
      stagedReason: item.staged_reason ?? null,
      zvooveEntryDate: item.zvoove_entry_date ?? null,
      onboardingNotRequired: item.onboarding_not_required === true,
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

export type ApplicantEmailCorrectionOutcome =
  | "recorded"
  | "unchanged"
  | "email_in_use"
  | "onboarding_started"
  | "invitation_in_flight"
  | "not_correctable"
  | "not_found";

const APPLICANT_CORRECTION_OUTCOMES = new Set<string>([
  "recorded",
  "unchanged",
  "email_in_use",
  "onboarding_started",
  "invitation_in_flight",
  "not_correctable",
]);

/**
 * Corrects an imported applicant's email via office_correct_applicant_email.
 * The RPC decides eligibility (imported, in_progress, onboarding never
 * opened, invitation not in flight), refuses addresses in use, invalidates
 * outstanding links and audits the change. It never sends anything.
 * invitationWasSent reports that a previous invitation had already been
 * sent to the old address and was not resent. Never logs the email.
 */
export async function recordApplicantEmailCorrection(
  inboundCandidateId: string,
  normalizedEmail: string,
  officeUserId: string,
  officeBranch: Branch,
): Promise<{ outcome: ApplicantEmailCorrectionOutcome; invitationWasSent: boolean }> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_correct_applicant_email", {
    p_inbound_candidate_id: inboundCandidateId,
    p_email: normalizedEmail,
    p_office_user_id: officeUserId,
    p_office_branch: officeBranch,
  });

  if (error) {
    if (error.code === "P0002") {
      return { outcome: "not_found", invitationWasSent: false };
    }
    console.error("Failed to record applicant email correction", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to record applicant email correction");
  }

  const row = (data as { outcome: string; invitation_was_sent: boolean | null }[] | null)?.[0];
  if (!row || !APPLICANT_CORRECTION_OUTCOMES.has(row.outcome)) {
    console.error("Failed to record applicant email correction", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to record applicant email correction");
  }
  return { outcome: row.outcome as ApplicantEmailCorrectionOutcome, invitationWasSent: row.invitation_was_sent === true };
}

/**
 * Prepares a new invitation after the applicant email was corrected
 * following an already-sent invitation (office_request_zvoove_invitation_resend).
 * Returns the applicant id to send to, or null when a resend is not
 * available (conditions not met, other branch, unknown candidate).
 */
export async function requestInvitationResend(
  inboundCandidateId: string,
  officeUserId: string,
  officeBranch: Branch,
): Promise<string | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_request_zvoove_invitation_resend", {
    p_inbound_candidate_id: inboundCandidateId,
    p_office_user_id: officeUserId,
    p_office_branch: officeBranch,
  });

  if (error) {
    if (error.code === "P0002") {
      return null;
    }
    console.error("Failed to request invitation resend", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to request invitation resend");
  }

  return (data as { applicant_id: string }[] | null)?.[0]?.applicant_id ?? null;
}

export type ReleaseInboundOutcome = "released" | "already_released" | "dismissed" | "not_releasable" | "not_found";

const RELEASE_OUTCOMES = new Set<string>(["released", "already_released", "dismissed", "not_releasable"]);

/**
 * Releases a staged (awaiting_release) candidate into the ordinary import
 * pipeline via office_release_zvoove_inbound_candidate: branch- and
 * user-checked, row-locked, audited, idempotent. It only changes the
 * candidate's state — the caller runs the normal import/invitation after
 * "released". Throws on infrastructure failure.
 */
export async function releaseInboundCandidate(
  inboundCandidateId: string,
  officeUserId: string,
  officeBranch: Branch,
): Promise<ReleaseInboundOutcome> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_release_zvoove_inbound_candidate", {
    p_inbound_candidate_id: inboundCandidateId,
    p_office_user_id: officeUserId,
    p_office_branch: officeBranch,
  });

  if (error) {
    if (error.code === "P0002") {
      return "not_found";
    }
    console.error("Failed to release inbound candidate", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to release inbound candidate");
  }

  const outcome = (data as { outcome: string }[] | null)?.[0]?.outcome;
  if (outcome && RELEASE_OUTCOMES.has(outcome)) {
    return outcome as ReleaseInboundOutcome;
  }

  console.error("Failed to release inbound candidate", { code: "UNEXPECTED_RESPONSE_SHAPE" });
  throw new Error("Failed to release inbound candidate");
}

export type DismissInboundOutcome = "dismissed" | "already_dismissed" | "not_dismissible" | "not_found";

const DISMISS_OUTCOMES = new Set<string>(["dismissed", "already_dismissed", "not_dismissible"]);

/**
 * Dismisses a staged candidate ("no onboarding required") via
 * office_dismiss_zvoove_inbound_candidate. Terminal and audited; the row is
 * kept so discovery never re-imports the id. Throws on infrastructure failure.
 */
export async function dismissInboundCandidate(
  inboundCandidateId: string,
  officeUserId: string,
  officeBranch: Branch,
): Promise<DismissInboundOutcome> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_dismiss_zvoove_inbound_candidate", {
    p_inbound_candidate_id: inboundCandidateId,
    p_office_user_id: officeUserId,
    p_office_branch: officeBranch,
  });

  if (error) {
    if (error.code === "P0002") {
      return "not_found";
    }
    console.error("Failed to dismiss inbound candidate", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to dismiss inbound candidate");
  }

  const outcome = (data as { outcome: string }[] | null)?.[0]?.outcome;
  if (outcome && DISMISS_OUTCOMES.has(outcome)) {
    return outcome as DismissInboundOutcome;
  }

  console.error("Failed to dismiss inbound candidate", { code: "UNEXPECTED_RESPONSE_SHAPE" });
  throw new Error("Failed to dismiss inbound candidate");
}

export type SuppressOnboardingOutcome = "suppressed" | "already_suppressed" | "not_suppressible" | "not_found";

const SUPPRESS_OUTCOMES = new Set<string>(["suppressed", "already_suppressed", "not_suppressible"]);

/**
 * Marks an imported applicant's onboarding as "not required" via
 * office_suppress_applicant_onboarding: excludes the applicant from every
 * automatic reminder, further invitation and export, without deleting or
 * changing anything about the applicant. reminderInFlight reports that an
 * automatic reminder was already claimed and may still complete once.
 * Throws on infrastructure failure.
 */
export async function suppressApplicantOnboarding(
  applicantId: string,
  officeUserId: string,
  officeBranch: Branch,
): Promise<{ outcome: SuppressOnboardingOutcome; reminderInFlight: boolean }> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_suppress_applicant_onboarding", {
    p_applicant_id: applicantId,
    p_office_user_id: officeUserId,
    p_office_branch: officeBranch,
  });

  if (error) {
    if (error.code === "P0002") {
      return { outcome: "not_found", reminderInFlight: false };
    }
    console.error("Failed to suppress applicant onboarding", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to suppress applicant onboarding");
  }

  const row = (data as { outcome: string; reminder_in_flight: boolean | null }[] | null)?.[0];
  if (!row || !SUPPRESS_OUTCOMES.has(row.outcome)) {
    console.error("Failed to suppress applicant onboarding", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to suppress applicant onboarding");
  }
  return { outcome: row.outcome as SuppressOnboardingOutcome, reminderInFlight: row.reminder_in_flight === true };
}
