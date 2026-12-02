"use server";

import { verifyOfficeSession } from "@/lib/office/session";
import { listOfficeApplicants, type OfficeApplicantListItem } from "@/lib/office/applicants-list-service";
import { suppressApplicantOnboarding } from "@/lib/office/invitations-service";
import { setApplicantOperationalOutcome, type OperationalOutcome } from "@/lib/office/operational-outcome-service";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NOT_AUTHORIZED_ERROR_MESSAGE = "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.";
const GENERIC_ERROR_MESSAGE = "Die Suche konnte nicht durchgeführt werden. Bitte versuchen Sie es erneut.";

/** Small enough to read at a glance while typing, per the ticket's own "5–8 useful matches" cap. */
const SUGGESTIONS_PAGE_SIZE = 8;

export type ApplicantSearchSuggestionsActionResult =
  | { success: true; items: OfficeApplicantListItem[] }
  | { success: false; error: string };

/**
 * Backs the live search-suggestions dropdown on /office/applicants
 * (components/office/applicant-search-autocomplete.tsx). Deliberately
 * calls the exact same listOfficeApplicants() the list page itself
 * uses — same office_list_applicants RPC, same improved search
 * predicate (name/email/id/phone) — rather than a second, parallel
 * search path. No filters (status/currentStatus/workflowStatus) are
 * applied here: a suggestion always resolves by navigating straight to
 * the applicant's detail page, so the list page's own active filters
 * are irrelevant to it.
 *
 * An empty/whitespace-only query short-circuits to an empty result
 * without ever reaching the RPC — the dropdown itself never calls this
 * action for an empty query either, this is defense in depth.
 */
export async function searchApplicantSuggestionsAction(
  query: string,
): Promise<ApplicantSearchSuggestionsActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  const trimmed = query.trim();
  if (!trimmed) {
    return { success: true, items: [] };
  }

  try {
    // Active applicants first, then concluded ones ("Nicht angetreten" / "Manuell erledigt", both representations):
    // a concluded applicant must stay findable by name. Both reads are the branch-scoped list RPC; archived
    // applicants are not part of the Office area (the Archiv belongs to Lohn).
    const [active, closed] = await Promise.all([
      listOfficeApplicants(session.branch, { search: trimmed, page: 1, pageSize: SUGGESTIONS_PAGE_SIZE }),
      listOfficeApplicants(session.branch, { search: trimmed, page: 1, pageSize: SUGGESTIONS_PAGE_SIZE, operationalView: "history" }),
    ]);
    const seen = new Set(active.items.map((item) => item.applicantId));
    const merged = [...active.items, ...closed.items.filter((item) => !seen.has(item.applicantId))].slice(0, SUGGESTIONS_PAGE_SIZE);
    return { success: true, items: merged };
  } catch {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }
}

export type MarkNotAttendedActionResult = { success: true; message: string } | { success: false; error: string };

/**
 * "Nicht angetreten": the applicant started onboarding but never submitted.
 * Reuses the applicant-level onboarding suppression (no automatic reminders,
 * no invitations, no export); deletes and changes nothing else. The RPC
 * refuses anyone who is no longer in progress (e.g. already submitted) or
 * was exported, and re-checks the Office branch.
 */
export async function markNotAttendedAction(applicantId: string): Promise<MarkNotAttendedActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  if (typeof applicantId !== "string" || !UUID_PATTERN.test(applicantId)) {
    return { success: false, error: "Diese Aktion ist nicht verfügbar." };
  }

  let result;
  try {
    result = await suppressApplicantOnboarding(applicantId, session.userId, session.branch);
  } catch {
    return { success: false, error: "Die Aktion konnte nicht ausgeführt werden. Bitte versuchen Sie es erneut." };
  }

  if (result.outcome === "suppressed" || result.outcome === "already_suppressed") {
    return {
      success: true,
      message: result.reminderInFlight
        ? "Als „Nicht angetreten“ markiert. Eine Erinnerung war bereits in Versand und kann noch einmal ankommen."
        : "Als „Nicht angetreten“ markiert. Es werden keine automatischen Erinnerungen mehr versendet.",
    };
  }
  if (result.outcome === "not_suppressible") {
    return { success: false, error: "Nicht möglich: Die Bewerbung wurde bereits eingereicht oder exportiert." };
  }
  return { success: false, error: "Diese Aktion ist nicht verfügbar." };
}

export type SetOperationalOutcomeActionResult = { success: true; message: string } | { success: false; error: string };

const OUTCOME_MESSAGES: Record<OperationalOutcome, string> = {
  nicht_angetreten: "Als „Nicht angetreten“ markiert. Alle Daten und der Verlauf bleiben erhalten.",
  manuell_erledigt: "Als „Manuell erledigt“ markiert. Alle Daten und der Verlauf bleiben erhalten.",
};

/**
 * Post-submission "Nicht angetreten" and "Manuell erledigt". The database
 * enforces eligibility, the branch and export conflicts; this action only
 * authenticates, validates input and maps the outcome to German feedback.
 */
export async function setOperationalOutcomeAction(
  applicantId: string,
  outcome: OperationalOutcome,
  reason?: string | null,
): Promise<SetOperationalOutcomeActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  if (
    typeof applicantId !== "string" ||
    !UUID_PATTERN.test(applicantId) ||
    (outcome !== "nicht_angetreten" && outcome !== "manuell_erledigt")
  ) {
    return { success: false, error: "Diese Aktion ist nicht verfügbar." };
  }
  const cleanReason = typeof reason === "string" && reason.trim() ? reason.trim() : null;
  if (cleanReason && cleanReason.length > 500) {
    return { success: false, error: "Der Grund darf höchstens 500 Zeichen lang sein." };
  }

  let result;
  try {
    result = await setApplicantOperationalOutcome(applicantId, outcome, cleanReason, session.userId, session.branch);
  } catch {
    return { success: false, error: "Die Aktion konnte nicht ausgeführt werden. Bitte versuchen Sie es erneut." };
  }

  switch (result) {
    case "set":
    case "already_set":
      return { success: true, message: OUTCOME_MESSAGES[outcome] };
    case "export_in_flight":
      return { success: false, error: "Ein Export läuft oder ist noch ungeklärt. Bitte versuchen Sie es später erneut." };
    case "outcome_conflict":
      return { success: false, error: "Für diese:n Bewerber:in wurde bereits ein anderer Status gesetzt." };
    default:
      return { success: false, error: "Diese Aktion ist für diese:n Bewerber:in nicht verfügbar." };
  }
}
