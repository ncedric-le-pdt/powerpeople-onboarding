import type { OfficeInvitationListItem } from "@/lib/office/invitations-service";
import type { InvitationCategory } from "@/lib/office/invitation-list-params";
import { APPLICANT_STATUS_LABELS } from "@/lib/office/applicant-labels";
import type { OfficeApplicantStatus } from "@/lib/office/applicants-list-service";

// The only place the Einladungen page turns raw inbound/invitation
// states into Office-facing German text. The raw technical state is
// always kept alongside (see formatInvitationTechnicalState) so Office
// can quote it to support.

export type InvitationStatusTone = "success" | "neutral" | "warning" | "danger" | "not_required";

export type InvitationStatusPresentation = {
  label: string;
  tone: InvitationStatusTone;
  explanation: string;
};

export const INVITATION_CATEGORY_LABELS: Record<InvitationCategory, string> = {
  awaiting_release: "Wartet auf Freigabe",
  sent: "Versendet",
  pending: "In Bearbeitung",
  invitation_failed: "Versand fehlgeschlagen",
  action_required: "Handlung erforderlich",
  dismissed: "Nicht erforderlich",
};

const STAGED_REASON_TEXT: Record<string, string> = {
  bootstrap: "der zvoove-Abgleich noch keinen vollständigen Durchlauf hatte",
  continuity_gap: "der zvoove-Abgleich zwischenzeitlich nicht lückenlos lief",
  legacy_path: "der Kandidat über einen veralteten Abgleichsweg gefunden wurde",
};

const INBOUND_STATUS_PRESENTATION: Record<string, InvitationStatusPresentation> = {
  awaiting_release: {
    label: "Wartet auf Freigabe",
    tone: "warning",
    explanation:
      "Der Kandidat wurde in zvoove gefunden, aber nicht automatisch eingeladen, weil nicht sicher ist, dass er neu ist. „Freigeben“ legt die Bewerbung an und sendet die Einladung. „Nicht erforderlich“ verwirft den Kandidaten ohne Einladung.",
  },
  dismissed: {
    label: "Nicht erforderlich",
    tone: "not_required",
    explanation: "Das Office hat entschieden, dass für diesen Kandidaten kein Onboarding nötig ist. Es wird keine Einladung versendet.",
  },
  discovered: {
    label: "Import läuft",
    tone: "neutral",
    explanation: "Der Kandidat wurde in zvoove gefunden und wird gerade übernommen.",
  },
  processing_failed: {
    label: "Import wird wiederholt",
    tone: "neutral",
    explanation: "Vorübergehender Fehler beim Abruf aus zvoove. Wird beim nächsten zvoove-Abgleich erneut versucht.",
  },
  import_failed: {
    label: "Import wird wiederholt",
    tone: "neutral",
    explanation: "Unerwarteter Fehler beim Anlegen der Bewerbung. Wird beim nächsten zvoove-Abgleich erneut versucht.",
  },
  email_missing: {
    label: "E-Mail-Adresse fehlt",
    tone: "warning",
    explanation:
      "In zvoove ist keine gültige E-Mail-Adresse hinterlegt. Bitte hier eintragen – danach wird die Bewerbung angelegt und die Einladung versendet. Eine nur in zvoove nachgetragene Adresse wird erst durch den automatischen zvoove-Abgleich übernommen.",
  },
  identity_conflict: {
    label: "Bereits vorhanden (Konflikt)",
    tone: "danger",
    explanation:
      "Die E-Mail-Adresse oder Personalnummer ist bereits einer anderen Bewerbung zugeordnet. Es wird nichts automatisch zusammengeführt – bitte mit dem Support klären.",
  },
  candidate_data_incomplete: {
    label: "Kandidatendaten unvollständig",
    tone: "warning",
    explanation: "Vor- oder Nachname fehlt in zvoove. Nach der Korrektur in zvoove bitte den Support informieren.",
  },
  candidate_not_found: {
    label: "Kandidat nicht gefunden",
    tone: "warning",
    explanation: "Der Kandidat ist in zvoove nicht (mehr) abrufbar – eventuell gelöscht oder verschoben.",
  },
  office_unmapped: {
    label: "Filiale nicht zugeordnet",
    tone: "warning",
    explanation: "Die zvoove-Filiale ist keinem PowerPeople-Standort zugeordnet. Bitte den Support informieren.",
  },
  personalnummer_unresolved: {
    label: "Personalnummer fehlt",
    tone: "warning",
    explanation: "Für den Kandidaten konnte keine Personalnummer ermittelt werden. Bitte den Support informieren.",
  },
};

const UNKNOWN_STATE: InvitationStatusPresentation = {
  label: "Unbekannter Status",
  tone: "warning",
  explanation: "Bitte den Support mit dem technischen Status informieren.",
};

/**
 * Both kinds of "not required" — an applicant-level suppression and a
 * candidate dismissed before import — which the list treats alike
 * (the same SQL category, the same Anzeige filter, the same amber look).
 */
export function isOnboardingNotRequired(item: OfficeInvitationListItem): boolean {
  return item.onboardingNotRequired || item.category === "dismissed";
}

/**
 * The single Office-facing status for one row, answering "what happened
 * to the invitation, and does Office need to do anything". Invitation
 * state wins once one exists; before that, the inbound (import) state.
 */
export function describeInvitationStatus(item: OfficeInvitationListItem): InvitationStatusPresentation {
  if (item.onboardingNotRequired) {
    return {
      label: "Onboarding nicht erforderlich",
      tone: "not_required",
      explanation:
        "Das Onboarding wurde im Office als nicht erforderlich markiert. Es gehen keine automatischen Erinnerungen oder weiteren Einladungen mehr raus und es ist kein Export möglich. Bereits versendete E-Mails und vorhandene Daten bleiben unverändert.",
    };
  }

  switch (item.invitationStatus) {
    case "sent":
      return {
        label: "Einladung versendet",
        tone: "success",
        explanation:
          "Die Einladung wurde erfolgreich versendet. Ein verlorener Link kann über die Startseite („Vorgang fortsetzen“ mit der E-Mail-Adresse) neu angefordert werden.",
      };
    case "failed":
      if (item.invitationErrorCode === "applicant_no_longer_eligible") {
        return {
          label: "Nicht versendet",
          tone: "neutral",
          explanation: "Die Bewerbung ist nicht mehr in Bearbeitung – eine Einladung ist nicht mehr nötig.",
        };
      }
      return {
        label: "Versand fehlgeschlagen",
        tone: "danger",
        explanation: "Der E-Mail-Versand ist fehlgeschlagen. Die Einladung kann hier nach kurzer Wartezeit erneut gesendet werden.",
      };
    case "blocked_data":
      return {
        label: "Einladung blockiert",
        tone: "danger",
        explanation: "Die E-Mail-Adresse der Bewerbung ist ungültig oder konnte nicht gelesen werden. Bitte den Support informieren.",
      };
    case "claimed":
      return { label: "Wird versendet …", tone: "neutral", explanation: "Die Einladung wird gerade versendet." };
    case "pending":
      return {
        label: "Einladung ausstehend",
        tone: "neutral",
        explanation: "Die Bewerbung wurde angelegt, die Einladung aber noch nicht versendet. Sie kann hier gesendet werden.",
      };
  }

  if (item.inboundStatus === "imported") {
    return {
      label: "Einladung ausstehend",
      tone: "neutral",
      explanation: "Die Bewerbung wurde angelegt, die Einladung aber noch nicht versendet. Sie kann hier gesendet werden.",
    };
  }

  if (item.inboundStatus === "email_missing" && item.correctedEmail) {
    return {
      label: "E-Mail ergänzt – Import ausstehend",
      tone: "warning",
      explanation:
        "Eine E-Mail-Adresse wurde im Office eingetragen, der Import ist aber noch nicht erfolgt. Speichern Sie die Adresse erneut, um den Import noch einmal anzustoßen.",
    };
  }

  return INBOUND_STATUS_PRESENTATION[item.inboundStatus] ?? UNKNOWN_STATE;
}

/** Short raw state for support, e.g. "Import: email_missing · Einladung: failed (provider_error)". */
export function formatInvitationTechnicalState(item: OfficeInvitationListItem): string {
  const inbound = item.inboundErrorCode && item.inboundErrorCode !== item.inboundStatus
    ? `${item.inboundStatus} (${item.inboundErrorCode})`
    : item.inboundStatus;
  const parts = [`Import: ${inbound}`];
  if (item.stagedReason) {
    parts.push(`Zurückgehalten: ${item.stagedReason}`);
  }
  if (item.onboardingNotRequired) {
    parts.push("Onboarding: nicht erforderlich");
  }
  if (item.invitationStatus) {
    const errorCode = item.invitationErrorCode ?? item.latestAttemptErrorCode;
    parts.push(`Einladung: ${item.invitationStatus}${errorCode ? ` (${errorCode})` : ""}`);
  }
  return parts.join(" · ");
}

export type OnboardingPhase = "not_created" | "not_started" | "started" | "terminal";

/**
 * The single interpretation of onboarding state for an Einladungen row,
 * shared by the Onboarding column and the email-correction messaging.
 * "Started" is the server's definition (onboarding_started in
 * office_list_zvoove_invitations, the same rule office_correct_applicant_email
 * enforces): the applicant consumed a resume link OR progressed beyond step 1.
 * Any applicant status other than in_progress (submitted, completed,
 * archived) is terminal.
 */
export function getOnboardingPhase(item: OfficeInvitationListItem): OnboardingPhase {
  if (!item.applicantId || !item.applicantStatus) return "not_created";
  if (item.applicantStatus !== "in_progress") return "terminal";
  return item.onboardingStarted || (item.applicantCurrentStep ?? 1) > 1 ? "started" : "not_started";
}

/** Applicant/onboarding column. null applicantId means no applicant exists yet. */
export function describeApplicantProgress(item: OfficeInvitationListItem): string {
  switch (getOnboardingPhase(item)) {
    case "not_created":
      return "Noch nicht angelegt";
    case "terminal":
      return APPLICANT_STATUS_LABELS[item.applicantStatus as OfficeApplicantStatus] ?? (item.applicantStatus as string);
    case "started":
      return "Onboarding begonnen";
    case "not_started":
      return "Onboarding noch nicht begonnen";
  }
}

/** The only row state in which Office may enter an email. */
export function canCorrectEmail(item: OfficeInvitationListItem): boolean {
  return item.inboundStatus === "email_missing";
}

/**
 * "Einladung senden" is offered only where the existing invitation
 * service could legitimately send: an imported, still in-progress
 * applicant whose invitation is pending (or not created yet) or failed
 * for a send-side reason. Never for a sent, in-flight or blocked
 * invitation. The service enforces all of this again server-side.
 */
export function canSendInvitation(item: OfficeInvitationListItem): boolean {
  if (item.onboardingNotRequired) {
    return false;
  }
  if (!item.applicantId || item.applicantStatus !== "in_progress" || item.inboundStatus !== "imported") {
    return false;
  }
  if (item.invitationStatus === null || item.invitationStatus === "pending") {
    return true;
  }
  return item.invitationStatus === "failed" && item.invitationErrorCode !== "applicant_no_longer_eligible";
}

/**
 * "E-Mail korrigieren" for an imported applicant: only while nobody has
 * opened the onboarding yet and no send is in flight. The RPC enforces
 * the same rules server-side; this only decides what Office is offered.
 * Not-yet-imported candidates are not editable here (the Zvoove email is
 * used at import; email_missing has its own form), and identity_conflict
 * is never resolved here.
 */
export function canEditApplicantEmail(item: OfficeInvitationListItem): boolean {
  return (
    !item.onboardingNotRequired &&
    item.inboundStatus === "imported" &&
    item.applicantId !== null &&
    item.applicantStatus === "in_progress" &&
    getOnboardingPhase(item) === "not_started" &&
    item.invitationStatus !== "claimed"
  );
}

/**
 * "Neue Einladung senden": the email was corrected after the invitation
 * had already gone to the previous address, and the onboarding has not
 * been opened. Server-side, office_request_zvoove_invitation_resend
 * re-checks every condition and allows it once.
 */
export function canResendInvitation(item: OfficeInvitationListItem): boolean {
  return (
    !item.onboardingNotRequired &&
    item.invitationStatus === "sent" &&
    item.emailCorrectedAfterSent &&
    getOnboardingPhase(item) === "not_started"
  );
}

/**
 * "Erinnern": the invitation has gone out and onboarding has not been
 * submitted. No waiting period. Only decides what Office is offered;
 * office_claim_invitation_reminder re-checks everything server-side.
 */
export function canSendInvitationReminder(item: OfficeInvitationListItem): boolean {
  return (
    !item.onboardingNotRequired &&
    item.inboundStatus === "imported" &&
    item.applicantId !== null &&
    item.invitationStatus === "sent" &&
    // Corrected after the send: the new address has not received its invitation yet.
    !item.emailCorrectedAfterSent &&
    item.applicantStatus === "in_progress"
  );
}

/** Why an imported applicant's email cannot be edited here, or null. */
export function emailCorrectionBlockedReason(item: OfficeInvitationListItem): string | null {
  if (item.inboundStatus !== "imported" || item.applicantId === null || canEditApplicantEmail(item)) {
    return null;
  }
  // Only an applicant who started but has not submitted needs this
  // explanation; submitted/completed/archived rows show nothing.
  if (getOnboardingPhase(item) === "terminal") {
    return null;
  }
  if (getOnboardingPhase(item) === "started") {
    return "E-Mail-Korrektur nur über den Support: das Onboarding wurde bereits begonnen.";
  }
  if (item.invitationStatus === "claimed") {
    return "Die Einladung wird gerade versendet.";
  }
  return null;
}

/** A staged candidate waiting for an Office decision. */
export function isAwaitingRelease(item: OfficeInvitationListItem): boolean {
  return item.inboundStatus === "awaiting_release";
}

/** "Freigeben" / "Nicht erforderlich" for a staged candidate. The RPCs re-check state and branch. */
export function canReleaseOrDismissCandidate(item: OfficeInvitationListItem): boolean {
  return isAwaitingRelease(item);
}

/**
 * "Onboarding nicht erforderlich" for an already imported applicant: only
 * while still in progress. The RPC additionally refuses anyone who was
 * exported (and is the authority); submitted/exported applicants need
 * special handling and are never offered this.
 */
export function canMarkOnboardingNotRequired(item: OfficeInvitationListItem): boolean {
  return (
    item.inboundStatus === "imported" &&
    item.applicantId !== null &&
    item.applicantStatus === "in_progress" &&
    !item.onboardingNotRequired
  );
}

/** Why the candidate was held back, in Office-facing German, or null. */
export function describeStagedReason(item: OfficeInvitationListItem): string | null {
  if (!isAwaitingRelease(item) || !item.stagedReason) {
    return null;
  }
  const reason = STAGED_REASON_TEXT[item.stagedReason];
  return reason ? `Zurückgehalten, weil ${reason}.` : null;
}
