"use server";

import { z } from "zod";
import { verifyOfficeSession } from "@/lib/office/session";
import { recordInboundEmailCorrection } from "@/lib/office/invitations-service";
import { processZvooveInboundCandidate } from "@/lib/zvoove/inbound/processing-service";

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

function importOutcomeMessage(outcome: string): string {
  switch (outcome) {
    case "imported":
      return "E-Mail-Adresse gespeichert. Die Bewerbung wurde angelegt – die Einladung wird automatisch in Kürze versendet.";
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

  let outcome: string;
  try {
    outcome = (await processZvooveInboundCandidate(inboundCandidateId, "candidate_id")).outcome;
  } catch (err) {
    console.error("office_inbound_email_correction_processing_failed", {
      message: err instanceof Error ? err.name : "UNKNOWN",
    });
    outcome = "unexpected_error";
  }

  return { success: true, message: importOutcomeMessage(outcome) };
}
