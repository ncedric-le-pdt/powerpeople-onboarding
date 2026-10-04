import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { generateResumeToken, hashResumeToken } from "@/lib/applicants/tokens";
import { buildApplicantRecoveryUrl } from "@/lib/applicants/recovery-links";
import { sendInvitationReminderEmail } from "@/lib/email/send-invitation-reminder-email";
import type { Branch } from "@/lib/data/branches";

// Same lifetime as every invitation link (see token-service.ts): 3 days.
const FRESH_LINK_LIFETIME_DAYS = 3;

export type InvitationReminderOutcome =
  | "sent"
  | "sent_unrecorded"
  | "onboarding_completed"
  | "not_eligible"
  | "invitation_not_sent"
  | "email_corrected_resend_needed"
  | "invalid_email"
  | "duplicate"
  | "not_found"
  | "send_failed"
  | "error";

type ClaimRow = {
  outcome: string;
  reminder_id: string | null;
  variant: "start_existing" | "start_fresh" | "continue" | null;
  recipient_email: string | null;
  first_name: string | null;
  expires_at: string | null;
};

const REJECTION_OUTCOMES = new Set<InvitationReminderOutcome>([
  "onboarding_completed",
  "not_eligible",
  "invitation_not_sent",
  "email_corrected_resend_needed",
  "invalid_email",
  "duplicate",
]);

async function finalize(reminderId: string, officeUserId: string, status: "sent" | "failed"): Promise<boolean> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_finalize_invitation_reminder", {
    p_reminder_id: reminderId,
    p_office_user_id: officeUserId,
    p_status: status,
  });
  if (error) {
    console.error("Failed to finalize invitation reminder", { code: error.code ?? "UNKNOWN" });
    return false;
  }
  return data === true;
}

/**
 * The manual Office "Erinnern" action. officeUserId and officeBranch must
 * be the server-verified session's values — eligibility and branch are
 * decided inside office_claim_invitation_reminder under row locks, never
 * from anything the client sent.
 *
 *   1. Mint a token (raw value stays in this scope; only the hash goes
 *      to the database) and claim: the RPC checks branch + eligibility,
 *      and only then stores the token and a 'claimed' history row. A
 *      completed applicant therefore yields no token, no email and no
 *      history row.
 *   2. Send the email. Resend idempotency key = the reminder row id.
 *   3. Finalize the row to 'sent' or 'failed'. Only 'sent' is shown as a
 *      successful Einladungs-Erinnerung; a failed send also retires the
 *      never-delivered token.
 *
 * Never touches automatic reminder state: it reads and writes only
 * 'invitation_reminder' rows.
 */
export async function sendInvitationReminder(
  inboundCandidateId: string,
  officeUserId: string,
  officeBranch: Branch,
): Promise<InvitationReminderOutcome> {
  const supabase = createAdminClient();

  const rawToken = generateResumeToken();
  const tokenHash = hashResumeToken(rawToken);
  const freshExpiresAt = new Date(Date.now() + FRESH_LINK_LIFETIME_DAYS * 24 * 60 * 60 * 1000).toISOString();

  const { data, error } = await supabase.rpc("office_claim_invitation_reminder", {
    p_inbound_candidate_id: inboundCandidateId,
    p_office_user_id: officeUserId,
    p_office_branch: officeBranch,
    p_token_hash: tokenHash,
    p_fresh_expires_at: freshExpiresAt,
  });

  if (error) {
    if (error.code === "P0002") {
      return "not_found";
    }
    console.error("Failed to claim invitation reminder", { code: error.code ?? "UNKNOWN" });
    return "error";
  }

  const claim = (data as ClaimRow[] | null)?.[0];
  if (!claim) {
    console.error("Failed to claim invitation reminder", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    return "error";
  }

  if (claim.outcome !== "claimed") {
    if (REJECTION_OUTCOMES.has(claim.outcome as InvitationReminderOutcome)) {
      return claim.outcome as InvitationReminderOutcome;
    }
    console.error("Failed to claim invitation reminder", { code: "UNEXPECTED_OUTCOME" });
    return "error";
  }

  if (!claim.reminder_id || !claim.variant || !claim.recipient_email || !claim.expires_at) {
    console.error("Failed to claim invitation reminder", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    return "error";
  }

  let linkUrl: string;
  try {
    linkUrl = buildApplicantRecoveryUrl(rawToken);
  } catch {
    console.error("Failed to build invitation reminder link", { code: "INVALID_URL_CONFIG" });
    await finalize(claim.reminder_id, officeUserId, "failed");
    return "send_failed";
  }

  const sendResult = await sendInvitationReminderEmail({
    variant: claim.variant === "continue" ? "continue" : "start",
    linkUrl,
    expiresAt: new Date(claim.expires_at),
    firstName: claim.first_name,
    recipientEmail: claim.recipient_email,
    idempotencyKey: `invitation-reminder:${claim.reminder_id}`,
  });

  if (!sendResult.success) {
    await finalize(claim.reminder_id, officeUserId, "failed");
    return "send_failed";
  }

  // The email is out. If recording that fails the row stays 'claimed' (the
  // duplicate guard keeps blocking a resend) and is reaped as failed
  // later — never shown in the history as a successful reminder without a
  // confirmed record; Office is told the truth about both facts.
  const recorded = await finalize(claim.reminder_id, officeUserId, "sent");
  return recorded ? "sent" : "sent_unrecorded";
}
