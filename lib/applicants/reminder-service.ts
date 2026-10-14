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
// Automatic reminders — two independent categories (T-REMINDER)
// ---------------------------------------------------------------------
// "standard" (every applicable required document except the health
// declaration) fires at 48 hours since first_activity_at; "infection_protection"
// (infection_protection_instruction only) fires separately at 7 days
// since the same timestamp. The two categories are independent
// end-to-end: independent DB eligibility windows, independent claim
// exclusivity (see the migration's widened unique index), independent
// idempotency keys — with one deliberate exception, the same-run
// combined send below, which sends one email instead of two.

export type AutomaticReminderCategory = "standard" | "infection_protection";

type AutomaticReminderCandidateRow = {
  applicant_id: string;
  email: string;
};

export type RunAutomaticRemindersSummary = {
  /** Distinct applicants considered this run, across both categories. */
  candidateCount: number;
  /** Reminder emails actually sent — a combined send (both categories at once) counts as one. */
  sentCount: number;
  skippedNoMissingDocumentsCount: number;
  /** Another concurrent/prior run already claimed or sent this applicant's reminder for the category in question — not a failure, the exclusivity working as designed. */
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
 * Reserves one automatic-reminder attempt for an applicant, scoped to
 * one category, via claim_automatic_document_reminder — before any
 * email is sent. Returns null when the RPC reports no claim (another
 * run already owns this applicant+category, or a genuine RPC error),
 * which the caller treats identically: this candidate/category is not
 * this run's to send. Claiming "standard" and "infection_protection"
 * for the same applicant are entirely independent calls — the widened
 * (applicant_id, reminder_category) unique index means one can succeed
 * while the other fails (or vice versa) with no interaction between them.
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
 * p_expected_category must match the row's own reminder_category
 * (immutable, set only at claim time) — a mismatch is a caller bug, not
 * a legitimate race, and the RPC rejects it loudly (P0002) rather than
 * finalizing the wrong row. Never throws — this runs after the email
 * has already been sent (or definitively failed to send); a finalize
 * failure here is logged and left for the claim to age past the
 * staleness threshold and be reaped as 'failed' by a future run's own
 * claim attempt for that same category, rather than blocking the batch
 * or attempting a risky retry loop from here.
 */
async function finalizeAutomaticReminder(
  reminderId: string,
  category: AutomaticReminderCategory,
  status: "sent" | "failed",
  recoveryTokenId: string | null,
): Promise<void> {
  const supabase = createAdminClient();
  const { error } = await supabase.rpc("finalize_automatic_document_reminder", {
    p_reminder_id: reminderId,
    p_expected_category: category,
    p_status: status,
    p_recovery_token_id: recoveryTokenId,
  });

  if (error) {
    console.error("Failed to finalize automatic document reminder", { code: error.code ?? "UNKNOWN", category });
  }
}

/**
 * Atomically finalizes the (standard, infection_protection) row pair a
 * combined send claimed — via finalize_combined_automatic_document_reminders,
 * which performs both rows' validation and both UPDATEs inside one
 * PL/pgSQL function call, so a failure partway through rolls back
 * everything that call did (see the migration's own header comment).
 * Returns whether finalization actually succeeded — unlike
 * finalizeAutomaticReminder (which never throws and returns void), the
 * caller here needs to know the outcome: sentCount must only be
 * incremented when both the send AND this atomic finalize succeeded.
 */
async function finalizeCombinedAutomaticReminder(
  standardReminderId: string,
  infectionReminderId: string,
  status: "sent" | "failed",
  recoveryTokenId: string | null,
): Promise<boolean> {
  const supabase = createAdminClient();
  const { error } = await supabase.rpc("finalize_combined_automatic_document_reminders", {
    p_standard_reminder_id: standardReminderId,
    p_infection_reminder_id: infectionReminderId,
    p_status: status,
    p_recovery_token_id: recoveryTokenId,
  });

  if (error) {
    console.error("Failed to atomically finalize combined automatic document reminder", {
      code: error.code ?? "UNKNOWN",
    });
    return false;
  }

  return true;
}

/**
 * Shared tail end of a single-category send, given a claim already
 * held for that exact category: mint a resume link, send the email
 * listing only this category's own missing documents, finalize. Used
 * both by the ordinary single-category path and by the combined path's
 * own partial-claim degradation (see processCombinedReminder) — in
 * both cases the claim itself has already been obtained by the caller.
 */
async function sendAndFinalizeSingleCategoryReminder(input: {
  applicantId: string;
  category: AutomaticReminderCategory;
  recipientEmail: string;
  missingDocuments: MissingDocument[];
  reminderId: string;
  summary: RunAutomaticRemindersSummary;
}): Promise<void> {
  const { applicantId, category, recipientEmail, missingDocuments, reminderId, summary } = input;

  const resumeLink = await issueReminderResumeLink(applicantId);
  if (!resumeLink) {
    await finalizeAutomaticReminder(reminderId, category, "failed", null);
    summary.failedCount += 1;
    return;
  }

  const sendResult = await sendDocumentReminderEmail({
    recipientEmail,
    resumeUrl: resumeLink.resumeUrl,
    missingDocumentLabels: missingDocuments.map((document) => document.label),
    // Stable per-category, per-applicant (never per-attempt) — a
    // category's own database claim already guarantees at most one
    // successful send for that category, ever, so this key is only
    // ever reused across retries of that same single logical reminder.
    idempotencyKey: `automatic-document-reminder:${category}:${applicantId}`,
  });

  if (!sendResult.success) {
    await finalizeAutomaticReminder(reminderId, category, "failed", resumeLink.recoveryTokenId);
    summary.failedCount += 1;
    return;
  }

  await finalizeAutomaticReminder(reminderId, category, "sent", resumeLink.recoveryTokenId);
  summary.sentCount += 1;
}

async function processSingleCategoryReminder(input: {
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

  await sendAndFinalizeSingleCategoryReminder({
    applicantId,
    category,
    recipientEmail,
    missingDocuments,
    reminderId: claim.reminderId,
    summary,
  });
}

/**
 * The same-run ≥7-day mixed case: an applicant who is independently
 * eligible for *both* categories in the same run, with both partitions
 * non-empty (by construction this only happens once the
 * infection_protection 7-day threshold has itself already elapsed —
 * never a premature "already overdue" claim about a document whose own
 * deadline hasn't arrived yet).
 *
 * Sends exactly ONE email and mints exactly ONE recovery token — one
 * combined message instead of two near-simultaneous ones (reminder
 * tokens no longer invalidate each other, so this is about not sending
 * the applicant two emails for one moment, not about link validity). The two
 * category rows are still claimed independently (so per-category
 * exclusivity and audit history stay exactly correct — each category
 * has its own claim, its own row, its own future eligibility), but once
 * both claims are obtained for this combined path, they are finalized
 * atomically together via finalize_combined_automatic_document_reminders
 * (see that RPC's own header comment) — never as two separate finalize
 * calls. This only collapses the *delivery* (token + email) and the
 * *finalization* into one each, never the claiming/record-keeping.
 *
 * Failure-atomicity, reasoned through explicitly (never blindly assumed
 * atomic — there is no cross-row transaction here, by design, matching
 * this codebase's existing claim/finalize posture elsewhere):
 *   - If only one of the two claims is obtained (the other lost a race
 *     to a concurrent run, or hit a genuine RPC error), this is no
 *     longer a combined send — degrade to the ordinary single-category
 *     path for whichever claim *was* obtained, and touch nothing for
 *     the other (it was never claimed by this call, so there is
 *     nothing to roll back).
 *   - If neither claim is obtained, this applicant/run contributes
 *     nothing (skippedAlreadyClaimedCount), exactly like the
 *     single-category "already claimed" case.
 *   - If the shared token mint fails after both claims succeed, both
 *     rows finalize 'failed' together via the one atomic RPC call —
 *     both remain independently retryable on a future run, exactly
 *     like a single-category token-mint failure.
 *   - If the Resend send fails after both claims succeed, same
 *     treatment: both rows finalize 'failed' together, since the one
 *     physical email covering both never went out.
 *   - Finalization of the two claimed rows is itself atomic —
 *     finalize_combined_automatic_document_reminders performs both
 *     rows' validation and both UPDATEs inside one PL/pgSQL function
 *     call (see that migration's own header comment), so the two rows
 *     can never be left split (one 'sent', one still 'claimed') as a
 *     result of this function, regardless of what happens to either
 *     individual UPDATE inside it. If that atomic finalize call itself
 *     fails (a real, if rare, database/connection failure distinct from
 *     "the email didn't send"), this counts as a failed attempt in the
 *     summary — never as sent — even though the one physical email may
 *     already be irreversibly delivered; this is the one unavoidable
 *     external-provider/database ambiguity inherent to sending an email
 *     and recording that fact as two separate systems, not something a
 *     broader distributed transaction across this codebase's RPCs would
 *     eliminate. What this specifically closes is the previously-real
 *     PARTIAL finalization state (one row sent, one row still claimed),
 *     not that ambiguity itself.
 */
async function processCombinedReminder(input: {
  applicantId: string;
  recipientEmail: string;
  standardMissing: MissingDocument[];
  infectionMissing: MissingDocument[];
  summary: RunAutomaticRemindersSummary;
}): Promise<void> {
  const { applicantId, recipientEmail, standardMissing, infectionMissing, summary } = input;

  const standardClaim = await claimAutomaticReminder(
    applicantId,
    "standard",
    recipientEmail,
    standardMissing.map((document) => document.documentType),
  );
  const infectionClaim = await claimAutomaticReminder(
    applicantId,
    "infection_protection",
    recipientEmail,
    infectionMissing.map((document) => document.documentType),
  );

  if (!standardClaim || !infectionClaim) {
    if (standardClaim) {
      await sendAndFinalizeSingleCategoryReminder({
        applicantId,
        category: "standard",
        recipientEmail,
        missingDocuments: standardMissing,
        reminderId: standardClaim.reminderId,
        summary,
      });
    } else if (infectionClaim) {
      await sendAndFinalizeSingleCategoryReminder({
        applicantId,
        category: "infection_protection",
        recipientEmail,
        missingDocuments: infectionMissing,
        reminderId: infectionClaim.reminderId,
        summary,
      });
    } else {
      summary.skippedAlreadyClaimedCount += 1;
    }
    return;
  }

  const resumeLink = await issueReminderResumeLink(applicantId);
  if (!resumeLink) {
    await finalizeCombinedAutomaticReminder(standardClaim.reminderId, infectionClaim.reminderId, "failed", null);
    summary.failedCount += 1;
    return;
  }

  const sendResult = await sendDocumentReminderEmail({
    recipientEmail,
    resumeUrl: resumeLink.resumeUrl,
    missingDocumentLabels: [...standardMissing, ...infectionMissing].map((document) => document.label),
    idempotencyKey: `automatic-document-reminder:combined:${applicantId}`,
  });

  const finalStatus: "sent" | "failed" = sendResult.success ? "sent" : "failed";
  const finalizeSucceeded = await finalizeCombinedAutomaticReminder(
    standardClaim.reminderId,
    infectionClaim.reminderId,
    finalStatus,
    resumeLink.recoveryTokenId,
  );

  // sentCount reflects a fully durable, correctly-recorded send — never
  // just "the provider accepted it" — so a send that succeeded but
  // whose atomic finalize call itself then failed is counted as failed,
  // not sent (see this function's own doc comment for why this specific
  // ambiguity is unavoidable and not something a broader transaction
  // would remove).
  if (sendResult.success && finalizeSucceeded) {
    summary.sentCount += 1;
  } else {
    summary.failedCount += 1;
  }
}

/**
 * Entry point for the scheduled job (the internal API route). Fetches
 * both categories' candidates independently (each already status/age/
 * no-active-reminder filtered at the database layer, per category — see
 * internal_list_automatic_reminder_candidates's own header comment),
 * then for each distinct applicant appearing in either list: computes
 * the current missing-document list exactly once, partitions it into
 * standardMissing/infectionMissing, and processes whichever category(ies)
 * are both threshold-eligible and have something in their own partition
 * — the ordinary single-category path when only one qualifies, or the
 * combined path (see processCombinedReminder) when both do in the same
 * run.
 *
 * One candidate's failure never aborts the batch — every candidate is
 * processed independently, and the summary reports counts rather than
 * throwing, so a single bad row (e.g. a transient Resend outage) never
 * blocks reminders that would otherwise succeed for every other
 * candidate in the same run.
 */
export async function runAutomaticReminders(): Promise<RunAutomaticRemindersSummary> {
  const summary: RunAutomaticRemindersSummary = {
    candidateCount: 0,
    sentCount: 0,
    skippedNoMissingDocumentsCount: 0,
    skippedAlreadyClaimedCount: 0,
    failedCount: 0,
  };

  const [standardCandidates, infectionCandidates] = await Promise.all([
    listAutomaticReminderCandidates("standard"),
    listAutomaticReminderCandidates("infection_protection"),
  ]);

  const standardEligible = new Map(standardCandidates.map((row) => [row.applicant_id, row.email]));
  const infectionEligible = new Map(infectionCandidates.map((row) => [row.applicant_id, row.email]));

  const applicantIds = new Set<string>([...standardEligible.keys(), ...infectionEligible.keys()]);
  summary.candidateCount = applicantIds.size;

  for (const applicantId of applicantIds) {
    const recipientEmail = standardEligible.get(applicantId) ?? infectionEligible.get(applicantId);
    if (!recipientEmail) {
      // Unreachable in practice (applicantId only ever comes from one of
      // the two maps' own keys), kept as an explicit guard rather than a
      // non-null assertion.
      summary.failedCount += 1;
      continue;
    }

    const missing = await computeMissingOrRejectedDocuments(applicantId);
    if (missing === null) {
      summary.failedCount += 1;
      continue;
    }

    const standardMissing = missing.filter(
      (document) => document.documentType !== DOCUMENT_TYPE.INFECTION_PROTECTION_INSTRUCTION,
    );
    const infectionMissing = missing.filter(
      (document) => document.documentType === DOCUMENT_TYPE.INFECTION_PROTECTION_INSTRUCTION,
    );

    const wantsStandard = standardEligible.has(applicantId) && standardMissing.length > 0;
    const wantsInfection = infectionEligible.has(applicantId) && infectionMissing.length > 0;

    if (!wantsStandard && !wantsInfection) {
      summary.skippedNoMissingDocumentsCount += 1;
      continue;
    }

    if (wantsStandard && wantsInfection) {
      await processCombinedReminder({ applicantId, recipientEmail, standardMissing, infectionMissing, summary });
      continue;
    }

    if (wantsStandard) {
      await processSingleCategoryReminder({
        applicantId,
        category: "standard",
        recipientEmail,
        missingDocuments: standardMissing,
        summary,
      });
    } else {
      await processSingleCategoryReminder({
        applicantId,
        category: "infection_protection",
        recipientEmail,
        missingDocuments: infectionMissing,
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
