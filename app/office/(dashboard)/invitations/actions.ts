"use server";

import { z } from "zod";
import { verifyOfficeSession } from "@/lib/office/session";
import {
  dismissInboundCandidate,
  recordApplicantEmailCorrection,
  recordInboundEmailCorrection,
  releaseInboundCandidate,
  requestInvitationResend,
  suppressApplicantOnboarding,
} from "@/lib/office/invitations-service";
import { getOfficeApplicantDetail } from "@/lib/office/applicant-detail-service";
import { processZvooveInboundCandidate } from "@/lib/zvoove/inbound/processing-service";
import { sendInvitationReminder, type InvitationReminderOutcome } from "@/lib/office/invitation-reminder-service";
import { processInvitationForApplicant } from "@/lib/zvoove/invitation/targeted-processing-service";

const NOT_AUTHORIZED_ERROR_MESSAGE = "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.";
const GENERIC_ERROR_MESSAGE = "Die E-Mail-Adresse konnte nicht gespeichert werden. Bitte versuchen Sie es erneut.";
const INVALID_EMAIL_MESSAGE = "Bitte geben Sie eine gültige E-Mail-Adresse ein.";
const EMAIL_IN_USE_MESSAGE =
  "Diese E-Mail-Adresse ist bereits einer anderen Bewerbung zugeordnet. Es wird nichts automatisch zusammengeführt.";
const NOT_CORRECTABLE_MESSAGE =
  "Für diesen Kandidaten kann keine E-Mail-Adresse mehr eingetragen werden – der Status hat sich inzwischen geändert.";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Same format bar as lib/zvoove/inbound/import-validation.ts, so an
// Office-entered email can never pass here and then fail the importer's
// own check. Normalized (trim + lower) the same way
// applicants_email_normalized_key compares addresses.
const correctionEmailSchema = z
  .string()
  .trim()
  .min(1)
  .max(254)
  .email()
  .transform((value) => value.toLowerCase());

export type CorrectInboundEmailActionResult =
  | { success: true; message: string }
  | { success: false; error: string };

/**
 * Office-facing text for one invitation send attempt through the existing
 * targeted invitation service (never a second sender). "not_claimable"
 * covers both an attempt already in flight and the failed-retry backoff
 * that claim_zvoove_invitation enforces.
 */
function invitationOutcomeMessage(outcome: string): string {
  switch (outcome) {
    case "sent":
      return "Die Einladung wurde versendet.";
    case "already_sent":
      return "Die Einladung wurde bereits versendet.";
    case "failed":
      return "Der Versand der Einladung ist fehlgeschlagen. Ein erneuter Versuch ist nach einigen Minuten möglich.";
    case "not_claimable":
      return "Die Einladung wird gerade versendet oder wurde eben erst versucht. Bitte in einigen Minuten erneut versuchen.";
    case "not_configured":
      return "Der E-Mail-Versand ist derzeit nicht eingerichtet. Bitte den Support informieren.";
    case "blocked_data":
      return "Die Einladung ist blockiert (ungültige E-Mail-Adresse der Bewerbung). Bitte den Support informieren.";
    case "not_eligible":
    case "applicant_no_longer_eligible":
      return "Für diese Bewerbung ist keine Einladung (mehr) möglich.";
    default:
      return "Die Einladung konnte nicht versendet werden. Bitte später erneut versuchen.";
  }
}

async function sendInvitation(applicantId: string): Promise<string> {
  try {
    return (await processInvitationForApplicant(applicantId)).outcome;
  } catch (err) {
    console.error("office_invitation_send_failed", { message: err instanceof Error ? err.name : "UNKNOWN" });
    return "unexpected_error";
  }
}

function importOutcomeMessage(outcome: string): string {
  switch (outcome) {
    case "imported":
      return "E-Mail-Adresse gespeichert. Die Bewerbung wurde angelegt.";
    case "identity_conflict":
      return "E-Mail-Adresse gespeichert, aber sie ist inzwischen einer anderen Bewerbung zugeordnet. Es wurde nichts zusammengeführt – bitte mit dem Support klären.";
    case "not_claimable":
    case "claim_lost":
      return "E-Mail-Adresse gespeichert. Der Kandidat wird gerade verarbeitet – der Status aktualisiert sich in Kürze. Falls nicht, bitte erneut speichern.";
    case "email_missing":
      return "E-Mail-Adresse gespeichert, der Import konnte aber noch nicht abgeschlossen werden. Bitte später erneut speichern.";
    default:
      return "E-Mail-Adresse gespeichert. Der Import konnte noch nicht abgeschlossen werden – der aktuelle Status steht in der Liste.";
  }
}

/**
 * Office email correction for one email_missing Zvoove candidate.
 *
 *   1. Re-verifies the Office session (a Server Action is its own
 *      endpoint) — user id and branch come only from the session.
 *   2. Validates and normalizes the email.
 *   3. Records it via office_correct_zvoove_inbound_email, which refuses
 *      an address already used by an applicant or pending for another
 *      candidate, and anything not currently email_missing.
 *   4. Hands the candidate to the existing, unchanged inbound pipeline
 *      (processZvooveInboundCandidate — the same claim-fenced
 *      fetch/validate/import the discovery sweep runs). The invitation
 *      itself is then sent by the regular invitation pass; nothing here
 *      sends email.
 *
 * "candidate_id" is the Personalnummer source the discovery sweep —
 * the only automatic path that retries email_missing candidates — uses
 * for exactly these rows.
 *
 * The email is never logged or echoed back.
 */
export async function correctInboundEmailAction(
  inboundCandidateId: string,
  email: string,
): Promise<CorrectInboundEmailActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  if (typeof inboundCandidateId !== "string" || !UUID_PATTERN.test(inboundCandidateId)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const parsed = correctionEmailSchema.safeParse(typeof email === "string" ? email : "");
  if (!parsed.success) {
    return { success: false, error: INVALID_EMAIL_MESSAGE };
  }

  let recorded;
  try {
    recorded = await recordInboundEmailCorrection(inboundCandidateId, parsed.data, session.userId, session.branch);
  } catch {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  if (recorded === "email_in_use") {
    return { success: false, error: EMAIL_IN_USE_MESSAGE };
  }
  if (recorded === "not_correctable") {
    return { success: false, error: NOT_CORRECTABLE_MESSAGE };
  }
  if (recorded === "not_found") {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  let processed: Awaited<ReturnType<typeof processZvooveInboundCandidate>>;
  try {
    processed = await processZvooveInboundCandidate(inboundCandidateId, "candidate_id");
  } catch (err) {
    console.error("office_inbound_email_correction_processing_failed", {
      message: err instanceof Error ? err.name : "UNKNOWN",
    });
    return { success: true, message: importOutcomeMessage("unexpected_error") };
  }

  if (processed.outcome !== "imported") {
    return { success: true, message: importOutcomeMessage(processed.outcome) };
  }

  // The periodic invitation pass may not be running (the Zvoove timers
  // can be paused), so the invitation for the applicant this correction
  // just created is sent here, once, through the existing targeted
  // invitation service.
  const invitationOutcome = await sendInvitation(processed.applicantId);
  return {
    success: true,
    message: `${importOutcomeMessage("imported")} ${invitationOutcomeMessage(invitationOutcome)}`,
  };
}

export type SendInvitationActionResult = { success: true; message: string } | { success: false; error: string };

const SEND_NOT_AVAILABLE_MESSAGE = "Für diese Bewerbung kann hier keine Einladung versendet werden.";

/**
 * Explicit "Einladung senden" for an imported applicant whose invitation
 * is still pending or has failed, needed because the periodic
 * invitation pass may be paused. Uses the existing targeted invitation
 * service, so every existing rule still applies: claim fencing, the
 * failed-retry backoff, "sent" is final (never re-sent), and only
 * in-progress applicants are eligible. The applicant must belong to the
 * caller's branch: getOfficeApplicantDetail is branch-scoped and treats
 * another branch's applicant exactly like an unknown one.
 */
export async function sendInvitationAction(applicantId: string): Promise<SendInvitationActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  if (typeof applicantId !== "string" || !UUID_PATTERN.test(applicantId)) {
    return { success: false, error: SEND_NOT_AVAILABLE_MESSAGE };
  }

  let detail;
  try {
    detail = await getOfficeApplicantDetail(applicantId, session.branch);
  } catch {
    return { success: false, error: SEND_NOT_AVAILABLE_MESSAGE };
  }
  if (detail.status === "not_found") {
    return { success: false, error: SEND_NOT_AVAILABLE_MESSAGE };
  }

  const outcome = await sendInvitation(applicantId);
  const message = invitationOutcomeMessage(outcome);
  return outcome === "sent" || outcome === "already_sent"
    ? { success: true, message }
    : { success: false, error: message };
}

export type CorrectApplicantEmailActionResult =
  | { success: true; message: string; email: string; resendAvailable: boolean }
  | { success: false; error: string };

const APPLICANT_EMAIL_MESSAGES: Record<string, string> = {
  email_in_use: EMAIL_IN_USE_MESSAGE,
  onboarding_started:
    "Die E-Mail-Adresse kann hier nicht mehr geändert werden: Das Onboarding wurde bereits über die bisherige Adresse begonnen. Bitte den Support informieren.",
  invitation_in_flight: "Die Einladung wird gerade versendet. Bitte in einem Moment erneut versuchen.",
  not_correctable: "Für diesen Kandidaten kann die E-Mail-Adresse hier nicht geändert werden.",
  not_found: "Die E-Mail-Adresse konnte nicht geändert werden. Bitte versuchen Sie es erneut.",
};

/**
 * "E-Mail korrigieren" for an imported applicant whose email is wrong.
 *
 * Re-verifies the Office session (user and branch come only from it),
 * validates/normalizes the email, and delegates every eligibility rule
 * to office_correct_applicant_email (imported, onboarding never opened,
 * invitation not in flight, address not used by another applicant or
 * pending for another candidate). On success, links already sent to the
 * previous address are invalidated and the change is audited.
 *
 * Never sends an invitation. If one had already been sent to the old
 * address, the result says so and offers the explicit resend instead.
 * The email is never logged.
 */
export async function correctApplicantEmailAction(
  inboundCandidateId: string,
  email: string,
): Promise<CorrectApplicantEmailActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  if (typeof inboundCandidateId !== "string" || !UUID_PATTERN.test(inboundCandidateId)) {
    return { success: false, error: APPLICANT_EMAIL_MESSAGES.not_found };
  }

  const parsed = correctionEmailSchema.safeParse(typeof email === "string" ? email : "");
  if (!parsed.success) {
    return { success: false, error: INVALID_EMAIL_MESSAGE };
  }

  let result;
  try {
    result = await recordApplicantEmailCorrection(inboundCandidateId, parsed.data, session.userId, session.branch);
  } catch {
    return { success: false, error: APPLICANT_EMAIL_MESSAGES.not_found };
  }

  if (result.outcome === "unchanged") {
    return {
      success: true,
      message: "Die E-Mail-Adresse ist bereits hinterlegt – es wurde nichts geändert.",
      email: parsed.data,
      resendAvailable: false,
    };
  }
  if (result.outcome !== "recorded") {
    return { success: false, error: APPLICANT_EMAIL_MESSAGES[result.outcome] ?? APPLICANT_EMAIL_MESSAGES.not_found };
  }

  return {
    success: true,
    email: parsed.data,
    resendAvailable: result.invitationWasSent,
    message: result.invitationWasSent
      ? "E-Mail-Adresse korrigiert. Die bisherige Einladung ging an die alte Adresse; ihr Link ist jetzt ungültig. Es wurde keine neue Einladung versendet – bitte „Neue Einladung senden“ verwenden."
      : "E-Mail-Adresse korrigiert. Es wurde keine Einladung versendet – bitte „Einladung senden“ verwenden, wenn die Einladung jetzt rausgehen soll.",
  };
}

/**
 * "Neue Einladung senden" after the email was corrected following an
 * already-sent invitation. office_request_zvoove_invitation_resend checks
 * branch and every condition under row locks and makes the invitation
 * sendable once; the send itself goes through the existing invitation
 * service (new attempt, new token, corrected address). A second click
 * finds the conditions no longer met and sends nothing.
 */
export async function resendInvitationAction(inboundCandidateId: string): Promise<SendInvitationActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  if (typeof inboundCandidateId !== "string" || !UUID_PATTERN.test(inboundCandidateId)) {
    return { success: false, error: SEND_NOT_AVAILABLE_MESSAGE };
  }

  let applicantId: string | null;
  try {
    applicantId = await requestInvitationResend(inboundCandidateId, session.userId, session.branch);
  } catch {
    return { success: false, error: SEND_NOT_AVAILABLE_MESSAGE };
  }
  if (applicantId === null) {
    return { success: false, error: SEND_NOT_AVAILABLE_MESSAGE };
  }

  const outcome = await sendInvitation(applicantId);
  const message = invitationOutcomeMessage(outcome);
  return outcome === "sent" ? { success: true, message } : { success: false, error: message };
}

const REMINDER_MESSAGES: Record<InvitationReminderOutcome, string> = {
  sent: "Die Erinnerung wurde versendet.",
  sent_unrecorded:
    "Die Erinnerung wurde versendet, konnte aber nicht im Kommunikationsverlauf vermerkt werden. Bitte nicht erneut senden.",
  onboarding_completed: "Das Onboarding wurde bereits abgeschlossen – es wird keine Erinnerung gesendet.",
  not_eligible: "Für diese Bewerbung kann keine Erinnerung gesendet werden.",
  invitation_not_sent: "Die Einladung wurde noch nicht versendet. Bitte zuerst die Einladung senden.",
  email_corrected_resend_needed:
    "Die E-Mail-Adresse wurde nach dem Versand korrigiert. Bitte zuerst „Neue Einladung senden“ verwenden.",
  invalid_email: "Die E-Mail-Adresse der Bewerbung ist ungültig. Bitte den Support informieren.",
  duplicate: "Es wird gerade bereits eine Erinnerung versendet. Bitte einen Moment warten.",
  not_found: "Für diese Bewerbung kann keine Erinnerung gesendet werden.",
  send_failed: "Der Versand der Erinnerung ist fehlgeschlagen. Es wurde nichts im Kommunikationsverlauf vermerkt.",
  error: "Die Erinnerung konnte nicht versendet werden. Bitte später erneut versuchen.",
};

export type SendInvitationReminderActionResult = { success: true; message: string } | { success: false; error: string };

/**
 * Manual "Erinnern" from the Einladungen list. A Server Action is its own
 * endpoint, so the Office session is re-verified here; user id and branch
 * come only from it. Eligibility (not completed, invitation sent, branch)
 * is decided server-side in office_claim_invitation_reminder — the button
 * being visible proves nothing.
 */
export async function sendInvitationReminderAction(inboundCandidateId: string): Promise<SendInvitationReminderActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  if (typeof inboundCandidateId !== "string" || !UUID_PATTERN.test(inboundCandidateId)) {
    return { success: false, error: REMINDER_MESSAGES.not_found };
  }

  let outcome: InvitationReminderOutcome;
  try {
    outcome = await sendInvitationReminder(inboundCandidateId, session.userId, session.branch);
  } catch (err) {
    console.error("office_invitation_reminder_failed", { message: err instanceof Error ? err.name : "UNKNOWN" });
    outcome = "error";
  }

  const message = REMINDER_MESSAGES[outcome];
  return outcome === "sent" || outcome === "sent_unrecorded" ? { success: true, message } : { success: false, error: message };
}

export type CandidateDecisionActionResult = { success: true; message: string } | { success: false; error: string };

const DECISION_NOT_AVAILABLE_MESSAGE = "Diese Aktion ist für den Kandidaten nicht (mehr) möglich. Bitte die Liste neu laden.";
const DECISION_GENERIC_ERROR_MESSAGE = "Die Aktion konnte nicht ausgeführt werden. Bitte versuchen Sie es erneut.";

function releaseImportMessage(outcome: string): string {
  switch (outcome) {
    case "imported":
      return "Freigegeben. Die Bewerbung wurde angelegt.";
    case "identity_conflict":
      return "Freigegeben, aber die E-Mail-Adresse oder Personalnummer ist bereits einer anderen Bewerbung zugeordnet. Es wurde nichts zusammengeführt – bitte mit dem Support klären.";
    case "email_missing":
      return "Freigegeben. In zvoove ist keine gültige E-Mail-Adresse hinterlegt – bitte hier eintragen, danach wird die Bewerbung angelegt.";
    case "not_claimable":
    case "claim_lost":
      return "Freigegeben. Der Kandidat wird gerade verarbeitet – der Status aktualisiert sich in Kürze.";
    default:
      return "Freigegeben. Der Import konnte noch nicht abgeschlossen werden – er wird automatisch wiederholt, der aktuelle Status steht in der Liste.";
  }
}

/**
 * "Freigeben" for a staged (awaiting_release) candidate.
 *
 *   1. Re-verifies the Office session — user id and branch come only from it.
 *   2. office_release_zvoove_inbound_candidate checks branch and state under
 *      a row lock, records who released and when, and is idempotent: a
 *      second click (or a concurrent one) reports "already released" and
 *      does nothing more.
 *   3. Only on the first, real release is the candidate handed to the
 *      unchanged inbound pipeline (processZvooveInboundCandidate — the same
 *      claim-fenced fetch/validate/import, including identity-conflict
 *      protection), then the invitation goes out through the existing
 *      targeted invitation service. A repeated click never sends again.
 *
 * Nothing is logged that identifies an applicant.
 */
export async function releaseCandidateAction(inboundCandidateId: string): Promise<CandidateDecisionActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  if (typeof inboundCandidateId !== "string" || !UUID_PATTERN.test(inboundCandidateId)) {
    return { success: false, error: DECISION_NOT_AVAILABLE_MESSAGE };
  }

  let released;
  try {
    released = await releaseInboundCandidate(inboundCandidateId, session.userId, session.branch);
  } catch {
    return { success: false, error: DECISION_GENERIC_ERROR_MESSAGE };
  }

  if (released === "already_released") {
    return { success: true, message: "Der Kandidat wurde bereits freigegeben." };
  }
  if (released === "dismissed") {
    return { success: false, error: "Der Kandidat wurde bereits als „nicht erforderlich“ verworfen." };
  }
  if (released !== "released") {
    return { success: false, error: DECISION_NOT_AVAILABLE_MESSAGE };
  }

  let processed: Awaited<ReturnType<typeof processZvooveInboundCandidate>>;
  try {
    processed = await processZvooveInboundCandidate(inboundCandidateId, "candidate_id");
  } catch (err) {
    console.error("office_candidate_release_processing_failed", {
      message: err instanceof Error ? err.name : "UNKNOWN",
    });
    return { success: true, message: releaseImportMessage("unexpected_error") };
  }

  if (processed.outcome !== "imported") {
    return { success: true, message: releaseImportMessage(processed.outcome) };
  }

  const invitationOutcome = await sendInvitation(processed.applicantId);
  return {
    success: true,
    message: `${releaseImportMessage("imported")} ${invitationOutcomeMessage(invitationOutcome)}`,
  };
}

/**
 * "Nicht erforderlich" for a staged candidate: terminal, audited, no
 * applicant, no invitation, never re-discovered. Server-side session and
 * branch checks, idempotent.
 */
export async function dismissCandidateAction(inboundCandidateId: string): Promise<CandidateDecisionActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  if (typeof inboundCandidateId !== "string" || !UUID_PATTERN.test(inboundCandidateId)) {
    return { success: false, error: DECISION_NOT_AVAILABLE_MESSAGE };
  }

  let outcome;
  try {
    outcome = await dismissInboundCandidate(inboundCandidateId, session.userId, session.branch);
  } catch {
    return { success: false, error: DECISION_GENERIC_ERROR_MESSAGE };
  }

  if (outcome === "dismissed") {
    return { success: true, message: "Als „nicht erforderlich“ markiert. Es wird keine Einladung versendet." };
  }
  if (outcome === "already_dismissed") {
    return { success: true, message: "Der Kandidat wurde bereits als „nicht erforderlich“ markiert." };
  }
  return { success: false, error: DECISION_NOT_AVAILABLE_MESSAGE };
}

/**
 * "Onboarding nicht erforderlich" for an already imported applicant.
 * Excludes the applicant from automatic reminders, further invitations and
 * export. Deletes nothing, revokes nothing, sends nothing. The RPC refuses
 * applicants who are no longer in progress or were exported.
 */
export async function markOnboardingNotRequiredAction(applicantId: string): Promise<CandidateDecisionActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  if (typeof applicantId !== "string" || !UUID_PATTERN.test(applicantId)) {
    return { success: false, error: DECISION_NOT_AVAILABLE_MESSAGE };
  }

  let result;
  try {
    result = await suppressApplicantOnboarding(applicantId, session.userId, session.branch);
  } catch {
    return { success: false, error: DECISION_GENERIC_ERROR_MESSAGE };
  }

  if (result.outcome === "suppressed" || result.outcome === "already_suppressed") {
    const base =
      result.outcome === "suppressed"
        ? "Das Onboarding wurde als „nicht erforderlich“ markiert. Es werden keine weiteren automatischen Erinnerungen versendet."
        : "Das Onboarding war bereits als „nicht erforderlich“ markiert.";
    return {
      success: true,
      message: result.reminderInFlight
        ? `${base} Eine Erinnerung war bereits in Versand und kann noch einmal ankommen.`
        : base,
    };
  }
  if (result.outcome === "not_suppressible") {
    return {
      success: false,
      error:
        "Für diese Bewerbung ist das nicht hier möglich (bereits eingereicht oder exportiert). Bitte den Support informieren.",
    };
  }
  return { success: false, error: DECISION_NOT_AVAILABLE_MESSAGE };
}
