import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { loadApplicantDocumentsDraft } from "@/lib/applicants/document-service";
import { createReminderRecoveryToken } from "@/lib/applicants/recovery-service";
import { buildApplicantRecoveryUrl } from "@/lib/applicants/recovery-links";
import {
  DOCUMENT_REQUIREMENT_DEFINITIONS,
  DOCUMENT_TYPE,
  outstandingDocumentRequirements,
} from "@/lib/onboarding/document-requirements";
import {
  sendDocumentReminderEmail,
  sendInfectionProtectionReminderEmail,
  sendDocumentRejectionEmail,
  sendOfficeMissingDocumentsRequestEmail,
} from "@/lib/email/send-document-reminder-emails";
import { listNotRequiredRequirementIds } from "@/lib/office/document-not-required-service";
import { listManuallyClosedRequirementIds } from "@/lib/office/document-completion-service";
import type { Branch } from "@/lib/data/branches";

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";
const NOTHING_MISSING_ERROR_MESSAGE =
  "Für diese:n Bewerber:in fehlen derzeit keine erforderlichen Dokumente.";

// Same local Map-from-canonical-catalog pattern already established in
// three other files (document-service.ts, applicant-detail-labels.ts,
// applicant-detail-service.ts) — not imported from any of them, since
// none is a good home for a reminder-specific label lookup and this
// project's own convention is a small local map per consuming file
// rather than a shared label-lookup module.
const DOCUMENT_TYPE_LABELS = new Map(
  DOCUMENT_REQUIREMENT_DEFINITIONS.map((definition) => [definition.documentType, definition.label]),
);

function formatDocumentTypeLabel(documentType: string): string {
  return DOCUMENT_TYPE_LABELS.get(documentType) ?? documentType;
}

export type MissingDocument = {
  requirementId: string;
  documentType: string;
  label: string;
};

/**
 * Branch-ownership check for the manual "Nachreichung anfordern" flow
 * below — the one Office mutation in this codebase that does real,
 * user-visible work (sends an email, mints a recovery token) *before*
 * its own recording RPC (office_record_document_reminder) ever runs,
 * and that RPC's own errors are logged-and-swallowed on the manual path
 * (see recordManualReminder's own comment), not surfaced to the caller.
 * Relying on that RPC's branch check alone would let a cross-branch
 * request still send a real email and issue a real, usable recovery
 * token before silently failing to record itself — so this must be
 * checked here, first, before any side effect. Fails closed (false) on
 * both "no such applicant" and a genuine query error — never throws, so
 * callers can treat "not in this branch" and "doesn't exist" as the
 * same generic outcome, same ownership-oracle avoidance as every other
 * branch check in this ticket.
 */
async function isApplicantInOfficeBranch(applicantId: string, officeBranch: Branch): Promise<boolean> {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("applicant_profiles")
    .select("branch")
    .eq("applicant_id", applicantId)
    .maybeSingle();

  if (error) {
    console.error("Failed to load applicant branch for reminder access check", {
      code: error.code ?? "UNKNOWN",
    });
    return false;
  }

  return data?.branch === officeBranch;
}

/**
 * A requirement "needs attention" exactly when it is not satisfied by
 * get_document_completion's own authoritative rule (at least one active
 * document with status 'uploaded' or 'verified') — reusing that exact
 * definition rather than inventing a second one, so "missing" here
 * means the identical thing it means everywhere else completion is
 * computed in this app. This deliberately also covers a requirement
 * whose only active document is 'rejected' or stuck at 'pending_upload'
 * — both genuinely need the applicant's attention, not just a bare
 * absence of any document at all.
 *
 * Filtered by isVisuallyRequired (not raw isRequired) — the same
 * distinction the Office document-visibility cleanup ticket already
 * established: several currently-applicable document types are
 * is_required=false in the database while still being exactly what the
 * applicant's own Documents/Review pages call "Erforderlich". The
 * reminder's missing-document list must match what the applicant
 * themselves currently sees as still needed, not the narrower raw
 * database flag.
 *
 * Returns null only on an underlying load failure (mirrors
 * loadApplicantDocumentsDraft's own null-on-failure convention) — never
 * null for "applicant not found", which the caller is expected to have
 * already ruled out.
 */
export async function computeMissingOrRejectedDocuments(
  applicantId: string,
): Promise<MissingDocument[] | null> {
  const draft = await loadApplicantDocumentsDraft(applicantId);
  if (!draft) {
    return null;
  }

  // Requirements Office marked "Nicht erforderlich" are never reminded about
  // (automatic or manual). Unknown (load failure) -> null, i.e. no reminder.
  const notRequired = await listNotRequiredRequirementIds(applicantId);
  if (notRequired === null) {
    return null;
  }

  // Likewise for Nachreichungen Office closed by hand ("Erledigt").
  const manuallyClosed = await listManuallyClosedRequirementIds(applicantId);
  if (manuallyClosed === null) {
    return null;
  }

  return outstandingDocumentRequirements(
    draft.requirements.filter((requirement) => !notRequired.has(requirement.id) && !manuallyClosed.has(requirement.id)),
    draft.documents,
  ).map((requirement) => ({
    requirementId: requirement.id,
    documentType: requirement.documentType,
    label: formatDocumentTypeLabel(requirement.documentType),
  }));
}

type ReminderResumeLink = { resumeUrl: string; recoveryTokenId: string };

async function issueReminderResumeLink(applicantId: string): Promise<ReminderResumeLink | null> {
  const tokenResult = await createReminderRecoveryToken(applicantId);
  if (!tokenResult.success) {
    return null;
  }
  try {
    const resumeUrl = buildApplicantRecoveryUrl(tokenResult.rawToken);
    return { resumeUrl, recoveryTokenId: tokenResult.recoveryTokenId };
  } catch {
    console.error("Failed to build reminder resume URL", { code: "INVALID_URL_CONFIG" });
    return null;
  }
}

/**
 * Records one *manual* reminder in applicant_document_reminders via
 * office_record_document_reminder, immediately, after the email has
 * already sent successfully — that RPC now only accepts
 * 'office_missing_documents_request' (see its own header comment): the
 * automatic path below uses a claim-before-send state machine instead,
 * specifically so a successful send can never go unrecorded. Never
 * throws — a recording failure after a successful manual send is logged
 * and swallowed, matching this codebase's established "the email
 * already went out, a history-write failure is not the applicant's
 * problem" posture. Manual sends are intentionally unlimited (no
 * exclusivity to protect), so this remaining, narrow gap is accepted
 * for the manual path only — Office can simply send again if needed.
 */
async function recordManualReminder(input: {
  applicantId: string;
  sentBy: string;
  recipientEmail: string;
  missingDocumentTypes: string[];
  recoveryTokenId: string | null;
  officeBranch: Branch;
}): Promise<void> {
  const supabase = createAdminClient();
  const { error } = await supabase.rpc("office_record_document_reminder", {
    p_applicant_id: input.applicantId,
    p_sent_by: input.sentBy,
    p_reminder_type: "office_missing_documents_request",
    p_recipient_email: input.recipientEmail,
    p_missing_document_types: input.missingDocumentTypes,
    p_recovery_token_id: input.recoveryTokenId,
    p_office_branch: input.officeBranch,
  });

  if (error) {
    console.error("Failed to record document reminder", { code: error.code ?? "UNKNOWN" });
  }
}

// ---------------------------------------------------------------------
// Automatic reminders — schedule v2: exactly two steps
// ---------------------------------------------------------------------
// Reminder 1 ("standard" category): one day after the applicant's actual
// submission (applicants.submitted_at), one email listing ALL still-missing
// required documents (the Infektionsschutz document included, whether Office
// requested it by hand or not). Reminder 2 ("infection_protection" category):
// five days after the SUCCESSFUL Reminder 1 (its sent_at), one final email
// about the Infektionsschutz document only. Nothing follows Reminder 2.
//
// Eligibility windows, the "already claimed/sent" exclusivity, the Reminder 2
// anchor and the cut-over policy for applicants from before the new schedule
// all live in the database (see migration 20261128100000): the candidate list
// is already due-and-unsent per step. This service only decides, from the live
// requirements at send time, whether something is still missing, then claims
// (one claim per applicant and step, ever), sends and finalizes. A definitely
// rejected send finalizes 'failed', which frees the step for a retry on a later
// run; an unknown outcome stays 'claimed' and is never retried automatically.

export type AutomaticReminderCategory = "standard" | "infection_protection";

type AutomaticReminderCandidateRow = {
  applicant_id: string;
  email: string;
};

export type RunAutomaticRemindersSummary = {
  /** Applicants considered this run, across both steps. */
  candidateCount: number;
  /** Reminder emails actually sent (each step's email counts once). */
  sentCount: number;
  skippedNoMissingDocumentsCount: number;
  /** Another concurrent/prior run already claimed or sent this applicant's reminder for the step — not a failure, the exclusivity working as designed. */
  skippedAlreadyClaimedCount: number;
  failedCount: number;
};

async function listAutomaticReminderCandidates(
  category: AutomaticReminderCategory,
): Promise<AutomaticReminderCandidateRow[]> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("internal_list_automatic_reminder_candidates", {
    p_category: category,
  });

  if (error) {
    console.error("Failed to list automatic reminder candidates", { code: error.code ?? "UNKNOWN", category });
    return [];
  }

  return (data ?? []) as AutomaticReminderCandidateRow[];
}

/**
 * Reserves one automatic-reminder attempt for an applicant and step via
 * claim_automatic_document_reminder — before any email is sent. Returns null
 * when the RPC reports no claim (another run already owns this applicant+step,
 * a requirement was closed by hand, or a genuine RPC error), which the caller
 * treats identically: this step is not this run's to send.
 */
async function claimAutomaticReminder(
  applicantId: string,
  category: AutomaticReminderCategory,
  recipientEmail: string,
  missingDocumentTypes: string[],
): Promise<{ reminderId: string } | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("claim_automatic_document_reminder", {
    p_applicant_id: applicantId,
    p_category: category,
    p_recipient_email: recipientEmail,
    p_missing_document_types: missingDocumentTypes,
  });

  if (error) {
    console.error("Failed to claim automatic document reminder", { code: error.code ?? "UNKNOWN", category });
    return null;
  }

  const row = (data as { reminder_id: string }[] | null)?.[0];
  return row ? { reminderId: row.reminder_id } : null;
}

/**
 * Transitions a claimed automatic-reminder row to its terminal outcome.
 * p_expected_category must match the row's own reminder_category (immutable,
 * set only at claim time) — a mismatch is a caller bug and the RPC rejects it
 * loudly (P0002). Never throws — this runs after the email has already been
 * sent (or definitively failed to send); a finalize failure is logged and the
 * row stays 'claimed', which blocks that step (no automatic retry).
 */
async function finalizeAutomaticReminder(
  reminderId: string,
  category: AutomaticReminderCategory,
  status: "sent" | "failed",
  recoveryTokenId: string | null,
): Promise<boolean> {
  const supabase = createAdminClient();
  const { error } = await supabase.rpc("finalize_automatic_document_reminder", {
    p_reminder_id: reminderId,
    p_expected_category: category,
    p_status: status,
    p_recovery_token_id: recoveryTokenId,
  });

  if (error) {
    console.error("Failed to finalize automatic document reminder", { code: error.code ?? "UNKNOWN", category });
    return false;
  }
  return true;
}

/**
 * One step for one applicant: claim, mint a resume link, send, finalize.
 * `missingDocuments` is what the email lists (Reminder 1: everything missing;
 * Reminder 2: the Infektionsschutz document only).
 */
async function processReminderStep(input: {
  applicantId: string;
  category: AutomaticReminderCategory;
  recipientEmail: string;
  missingDocuments: MissingDocument[];
  summary: RunAutomaticRemindersSummary;
}): Promise<void> {
  const { applicantId, category, recipientEmail, missingDocuments, summary } = input;

  const claim = await claimAutomaticReminder(
    applicantId,
    category,
    recipientEmail,
    missingDocuments.map((document) => document.documentType),
  );
  if (!claim) {
    summary.skippedAlreadyClaimedCount += 1;
    return;
  }

  const resumeLink = await issueReminderResumeLink(applicantId);
  if (!resumeLink) {
    await finalizeAutomaticReminder(claim.reminderId, category, "failed", null);
    summary.failedCount += 1;
    return;
  }

  const missingDocumentLabels = missingDocuments.map((document) => document.label);
  // Stable per step and applicant (never per attempt): the database claim already
  // guarantees at most one successful send per step, so this key is only ever
  // reused across retries of the same single logical reminder.
  const idempotencyKey = `automatic-document-reminder:v2:${category}:${applicantId}`;
  const sendResult =
    category === "standard"
      ? await sendDocumentReminderEmail({ recipientEmail, resumeUrl: resumeLink.resumeUrl, missingDocumentLabels, idempotencyKey })
      : await sendInfectionProtectionReminderEmail({
          recipientEmail,
          resumeUrl: resumeLink.resumeUrl,
          missingDocumentLabels,
          idempotencyKey,
        });

  if (!sendResult.success) {
    if (sendResult.ambiguous) {
      // Unknown outcome: the email may already have been accepted. The row stays 'claimed' and is
      // an unresolved send: the candidate list never offers a step with a 'claimed' row again, so
      // there is no automatic retry. A retry would carry a new recovery link under the same
      // idempotency key (the provider rejects that for 24 h and accepts it afterwards, which would
      // send a second copy), and the original body cannot be rebuilt (only the token hash is
      // stored). It is never recorded as sent or failed without evidence.
      console.error("Automatic document reminder send unresolved", { code: "SEND_OUTCOME_UNKNOWN", category });
      summary.failedCount += 1;
      return;
    }
    await finalizeAutomaticReminder(claim.reminderId, category, "failed", resumeLink.recoveryTokenId);
    summary.failedCount += 1;
    return;
  }

  // The email is already out; a finalize failure leaves the row 'claimed' (blocking a
  // second send) and is counted as failed in the summary.
  const finalized = await finalizeAutomaticReminder(claim.reminderId, category, "sent", resumeLink.recoveryTokenId);
  if (finalized) {
    summary.sentCount += 1;
  } else {
    summary.failedCount += 1;
  }
}

/**
 * Entry point for the scheduled job (the internal API route). Fetches the due
 * candidates of each step (already status/age/anchor/not-yet-sent filtered in
 * the database) and, per applicant, recomputes what is missing right now:
 *   - Reminder 1: nothing missing -> no email; otherwise one email with all of it.
 *   - Reminder 2: the Infektionsschutz document no longer missing (uploaded,
 *     Erledigt, Nicht erforderlich) -> no email and the sequence simply ends;
 *     otherwise one email about that document only.
 *
 * One candidate's failure never aborts the batch; the summary reports counts.
 */
export async function runAutomaticReminders(): Promise<RunAutomaticRemindersSummary> {
  const summary: RunAutomaticRemindersSummary = {
    candidateCount: 0,
    sentCount: 0,
    skippedNoMissingDocumentsCount: 0,
    skippedAlreadyClaimedCount: 0,
    failedCount: 0,
  };

  const [firstCandidates, finalCandidates] = await Promise.all([
    listAutomaticReminderCandidates("standard"),
    listAutomaticReminderCandidates("infection_protection"),
  ]);
  summary.candidateCount = new Set([...firstCandidates, ...finalCandidates].map((row) => row.applicant_id)).size;

  const steps: { category: AutomaticReminderCategory; candidates: AutomaticReminderCandidateRow[] }[] = [
    { category: "standard", candidates: firstCandidates },
    { category: "infection_protection", candidates: finalCandidates },
  ];

  for (const { category, candidates } of steps) {
    for (const candidate of candidates) {
      const missing = await computeMissingOrRejectedDocuments(candidate.applicant_id);
      if (missing === null) {
        summary.failedCount += 1;
        continue;
      }

      const listed =
        category === "standard"
          ? missing
          : missing.filter((document) => document.documentType === DOCUMENT_TYPE.INFECTION_PROTECTION_INSTRUCTION);
      if (listed.length === 0) {
        summary.skippedNoMissingDocumentsCount += 1;
        continue;
      }

      await processReminderStep({
        applicantId: candidate.applicant_id,
        category,
        recipientEmail: candidate.email,
        missingDocuments: listed,
        summary,
      });
    }
  }

  return summary;
}

// ---------------------------------------------------------------------
// Office "Nachreichung anfordern"
// ---------------------------------------------------------------------

export type PreviewMissingDocumentsResult =
  | { success: true; missingDocuments: MissingDocument[] }
  | { success: false; error: string };

/**
 * Read-only preview for the confirm dialog — "Office sees what will be
 * requested before sending" (this ticket's own requirement). Computes
 * the same live missing-document list sendOfficeMissingDocumentsRequest
 * will recompute independently at actual send time; this function has
 * no side effects and the two are never assumed to agree by construction
 * (the send path never trusts a client-supplied list from this preview).
 */
export async function previewMissingDocumentsForRequest(
  applicantId: string,
  officeBranch: Branch,
): Promise<PreviewMissingDocumentsResult> {
  if (!(await isApplicantInOfficeBranch(applicantId, officeBranch))) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const missing = await computeMissingOrRejectedDocuments(applicantId);
  if (missing === null) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }
  if (missing.length === 0) {
    return { success: false, error: NOTHING_MISSING_ERROR_MESSAGE };
  }
  return { success: true, missingDocuments: missing };
}

export type SendOfficeMissingDocumentsRequestResult =
  | { success: true; missingDocuments: MissingDocument[] }
  | { success: false; error: string };

/**
 * The manual "Nachreichung anfordern" send. officeUserId must already
 * be the server-verified caller's id (lib/office/session.ts's
 * verifyOfficeSession()) — this function trusts its caller on that
 * exactly like every other Office mutation in this codebase. Allowed
 * for an applicant in any status with something currently missing —
 * per this ticket's explicit requirement, this includes an already-
 * submitted applicant (Office reviewing after submission and finding a
 * missing/rejected required document), which is exactly what
 * applicant_has_open_document_request (set by recordReminder below,
 * once this call succeeds) then narrowly authorizes on the upload
 * RPCs — nothing else about a submitted applicant's onboarding becomes
 * editable.
 *
 * Recomputes the missing-document list fresh here rather than trusting
 * whatever previewMissingDocumentsForRequest showed moments earlier —
 * the list that actually gets emailed and recorded is always freshly
 * derived, never client-supplied.
 */
export async function sendOfficeMissingDocumentsRequest(
  applicantId: string,
  officeUserId: string,
  recipientEmail: string,
  officeBranch: Branch,
): Promise<SendOfficeMissingDocumentsRequestResult> {
  if (!(await isApplicantInOfficeBranch(applicantId, officeBranch))) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const missing = await computeMissingOrRejectedDocuments(applicantId);
  if (missing === null) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }
  if (missing.length === 0) {
    return { success: false, error: NOTHING_MISSING_ERROR_MESSAGE };
  }

  const resumeLink = await issueReminderResumeLink(applicantId);
  if (!resumeLink) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const sendResult = await sendOfficeMissingDocumentsRequestEmail({
    recipientEmail,
    resumeUrl: resumeLink.resumeUrl,
    missingDocumentLabels: missing.map((document) => document.label),
  });

  if (!sendResult.success) {
    return { success: false, error: sendResult.error };
  }

  await recordManualReminder({
    applicantId,
    sentBy: officeUserId,
    recipientEmail,
    missingDocumentTypes: missing.map((document) => document.documentType),
    recoveryTokenId: resumeLink.recoveryTokenId,
    officeBranch,
  });

  return { success: true, missingDocuments: missing };
}

// ---------------------------------------------------------------------
// Office document rejection notification
// ---------------------------------------------------------------------

export type RejectionNotificationOutcome = "sent" | "failed";

async function finalizeRejectionNotification(
  reminderId: string,
  status: "sent" | "failed",
  recoveryTokenId: string | null,
): Promise<boolean> {
  const supabase = createAdminClient();
  const { error } = await supabase.rpc("finalize_document_rejection_notification", {
    p_reminder_id: reminderId,
    p_status: status,
    p_recovery_token_id: recoveryTokenId,
  });

  if (error) {
    console.error("Failed to finalize document rejection notification", { code: error.code ?? "UNKNOWN" });
    return false;
  }
  return true;
}

/**
 * Sends the rejection email for one claimed notification row (created
 * atomically with the rejection by office_reject_document_and_request_replacement,
 * or re-claimed by office_retry_document_rejection_notification) and
 * records the outcome on that row. The caller owns the claim: this must
 * only be called when the RPC returned should_notify = true, which is
 * what guarantees a single sender per attempt.
 *
 * Never throws and never rolls anything back — the rejection and the
 * opened Nachreichung access are already committed. A failure at any
 * step (token, URL, Resend) leaves the row 'failed', which Office can
 * retry. Reuses the #61 reminder recovery token (hashed at rest, 3-day
 * expiry, redirect to the Documents page) and the shared Resend sender.
 */
export async function sendDocumentRejectionNotification(input: {
  reminderId: string;
  applicantId: string;
  recipientEmail: string;
  documentType: string;
  rejectionReason: string;
}): Promise<RejectionNotificationOutcome> {
  try {
    const resumeLink = await issueReminderResumeLink(input.applicantId);
    if (!resumeLink) {
      await finalizeRejectionNotification(input.reminderId, "failed", null);
      return "failed";
    }

    const sendResult = await sendDocumentRejectionEmail({
      recipientEmail: input.recipientEmail,
      resumeUrl: resumeLink.resumeUrl,
      documentLabel: formatDocumentTypeLabel(input.documentType),
      rejectionReason: input.rejectionReason,
      idempotencyKey: `document-rejection/${input.reminderId}/${resumeLink.recoveryTokenId}`,
    });

    if (!sendResult.success) {
      await finalizeRejectionNotification(input.reminderId, "failed", null);
      return "failed";
    }

    // If this finalize fails the row stays 'claimed' and is treated as
    // stale (=> retryable) after the claim threshold; the email itself
    // already went out, same accepted narrow gap as the manual request.
    await finalizeRejectionNotification(input.reminderId, "sent", resumeLink.recoveryTokenId);
    return "sent";
  } catch {
    console.error("Failed to send document rejection notification", { code: "UNEXPECTED" });
    await finalizeRejectionNotification(input.reminderId, "failed", null).catch(() => false);
    return "failed";
  }
}
