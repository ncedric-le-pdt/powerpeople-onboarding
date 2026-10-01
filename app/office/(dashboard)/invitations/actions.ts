"use server";

import { z } from "zod";
import { verifyOfficeSession } from "@/lib/office/session";
import { recordInboundEmailCorrection } from "@/lib/office/invitations-service";
import { getOfficeApplicantDetail } from "@/lib/office/applicant-detail-service";
import { processZvooveInboundCandidate } from "@/lib/zvoove/inbound/processing-service";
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
