"use client";

import { Fragment, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useInvitationNotice } from "@/components/office/invitation-notice";
import { HighlightedName } from "@/components/office/find-in-table";
import { buildApplicantDetailHref } from "@/lib/office/applicant-navigation";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import {
  canCorrectEmail,
  canEditApplicantEmail,
  canMarkOnboardingNotRequired,
  canReleaseOrDismissCandidate,
  describeStagedReason,
  canResendInvitation,
  canSendInvitation,
  canSendInvitationReminder,
  emailCorrectionBlockedReason,
  describeApplicantProgress,
  describeInvitationStatus,
  getOnboardingPhase,
  isOnboardingNotRequired,
  formatInvitationTechnicalState,
  type InvitationStatusTone,
} from "@/lib/office/invitation-labels";
import type { OfficeInvitationListItem } from "@/lib/office/invitations-service";
import { InvitationEmailCorrectionForm } from "@/components/office/invitation-email-correction-form";
import { SendInvitationButton } from "@/components/office/send-invitation-button";
import { ApplicantEmailCorrectionForm } from "@/components/office/applicant-email-correction-form";
import { InvitationReminderButton } from "@/components/office/invitation-reminder-button";
import { ResendInvitationButton } from "@/components/office/resend-invitation-button";
import { ConfirmDialog } from "@/components/office/confirm-dialog";
import {
  dismissCandidateAction,
  markOnboardingNotRequiredAction,
  releaseCandidateAction,
  type CandidateDecisionActionResult,
} from "@/app/office/(dashboard)/invitations/actions";

type RowNotice = { tone: "success" | "error"; message: string };

/**
 * State a successful applicant-email correction returned. Applied only
 * while the server-rendered row still shows the email it was recorded
 * against; once newer server data arrives, that wins.
 */
type EmailOverride = {
  baseEmail: string | null;
  email: string;
  resendAvailable: boolean;
  invitationStatus: string | null;
};

type ExpandedForm = "missing" | "applicant";

type DecisionKind = "release" | "dismiss" | "not_required";

type PendingDecision = { kind: DecisionKind; item: OfficeInvitationListItem };

const DECISION_COPY: Record<DecisionKind, { title: string; confirmLabel: string; pendingLabel: string }> = {
  release: { title: "Kandidat freigeben?", confirmLabel: "Freigeben und einladen", pendingLabel: "Wird freigegeben …" },
  dismiss: { title: "Als nicht erforderlich markieren?", confirmLabel: "Nicht erforderlich", pendingLabel: "Wird gespeichert …" },
  not_required: {
    title: "Onboarding als nicht erforderlich markieren?",
    confirmLabel: "Als nicht erforderlich markieren",
    pendingLabel: "Wird gespeichert …",
  },
};

function decisionDescription(decision: PendingDecision): string {
  switch (decision.kind) {
    case "release":
      return "Die Bewerbung wird angelegt und die Einladungs-E-Mail sofort an den Kandidaten gesendet. Bitte nur freigeben, wenn der Kandidat im Office noch nicht bearbeitet wurde.";
    case "dismiss":
      return "Der Kandidat wird verworfen: Es wird keine Bewerbung angelegt und keine Einladung versendet. Er taucht nicht erneut in dieser Liste als neu auf.";
    case "not_required": {
      const base =
        "Die Bewerbung bleibt mit allen Daten erhalten. Es gehen keine automatischen Erinnerungen oder weiteren Einladungen mehr raus und ein Export ist nicht mehr möglich. Das lässt sich hier nicht rückgängig machen.";
      return getOnboardingPhase(decision.item) === "started"
        ? `${base} Achtung: Die Bewerberin bzw. der Bewerber hat das Onboarding bereits begonnen.`
        : base;
    }
  }
}

type InvitationTableProps = {
  items: OfficeInvitationListItem[];
};

const COLUMN_COUNT = 7;

const TONE_STYLES: Record<InvitationStatusTone, string> = {
  success: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  neutral: "bg-brand-bg-secondary text-brand-charcoal ring-brand-border",
  warning: "bg-orange-50 text-orange-700 ring-orange-200",
  danger: "bg-red-50 text-red-700 ring-red-200",
  not_required: "bg-amber-100 text-amber-900 ring-amber-300",
};

// Light amber row with a left accent; the visible status label (not the
// color) carries the meaning. The accent sits on the first cell because
// borders on <tr> are unreliable in collapsed tables.
const NOT_REQUIRED_ROW = "bg-amber-50 hover:bg-amber-100/70";
const NOT_REQUIRED_ACCENT_CELL = "border-l-4 border-amber-400";

/** The most relevant timestamp for the "Einladung" column: sent, else last attempt. */
function invitationTimestamp(item: OfficeInvitationListItem): string | null {
  if (item.invitationSentAt) return `Versendet ${formatGermanDateTime(item.invitationSentAt)}`;
  const attemptedAt = item.latestAttemptAt ?? item.invitationLastAttemptedAt;
  if (attemptedAt) return `Letzter Versuch ${formatGermanDateTime(attemptedAt)}`;
  return null;
}

/**
 * Einladungen list: one row per Zvoove candidate PowerPeople has seen,
 * in the order office_list_zvoove_invitations returns (newest first).
 * Rows in email_missing expand inline to the email correction form;
 * every other row only shows its state. The "Erinnerung" column offers
 * the manual reminder while an invited applicant has not submitted
 * onboarding.
 */
export function InvitationTable({ items }: InvitationTableProps) {
  const [expanded, setExpanded] = useState<Record<string, ExpandedForm | undefined>>({});
  const [emailOverrides, setEmailOverrides] = useState<Record<string, EmailOverride>>({});
  const [resendDone, setResendDone] = useState<Record<string, boolean>>({});
  const [notices, setNotices] = useState<Record<string, RowNotice>>({});
  const router = useRouter();
  const [decision, setDecision] = useState<PendingDecision | null>(null);
  const [decisionSubmitting, setDecisionSubmitting] = useState(false);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const { show: showNotice } = useInvitationNotice();

  async function confirmDecision() {
    if (!decision || decisionSubmitting) return;
    setDecisionSubmitting(true);
    setDecisionError(null);
    let result: CandidateDecisionActionResult;
    try {
      if (decision.kind === "release") {
        result = await releaseCandidateAction(decision.item.inboundCandidateId);
      } else if (decision.kind === "dismiss") {
        result = await dismissCandidateAction(decision.item.inboundCandidateId);
      } else {
        result = await markOnboardingNotRequiredAction(decision.item.applicantId as string);
      }
    } catch {
      result = { success: false, error: "Die Aktion konnte nicht ausgeführt werden. Bitte versuchen Sie es erneut." };
    }
    setDecisionSubmitting(false);

    if (!result.success) {
      setDecisionError(result.error);
      return;
    }
    if (decision.kind === "release") {
      setNotices((current) => ({
        ...current,
        [decision.item.inboundCandidateId]: { tone: "success", message: result.message },
      }));
    } else {
      // Both "nicht erforderlich" outcomes leave the default (Aktiv) list on
      // refresh, so the confirmation can't live in the row.
      showNotice(result.message);
    }
    setDecision(null);
    router.refresh();
  }

  return (
    <>
    <div className="relative overflow-x-auto rounded-2xl border border-brand-border bg-white">
      <table className="w-full min-w-[1040px] text-left text-sm">
        <thead className="border-b border-brand-border bg-brand-bg-secondary text-xs uppercase tracking-wide text-brand-muted">
          <tr>
            <th scope="col" className="px-4 py-3">
              Erfasst
            </th>
            <th scope="col" className="px-4 py-3">
              Kandidat:in
            </th>
            <th scope="col" className="px-4 py-3">
              E-Mail
            </th>
            <th scope="col" className="px-4 py-3">
              Status
            </th>
            <th scope="col" className="px-4 py-3">
              Einladung
            </th>
            <th scope="col" className="px-4 py-3">
              Onboarding
            </th>
            <th scope="col" className="px-4 py-3">
              Erinnerung
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-brand-border">
          {items.map((serverItem) => {
            const override = emailOverrides[serverItem.inboundCandidateId];
            const overrideActive = override !== undefined && override.baseEmail === serverItem.email;
            const item: OfficeInvitationListItem = overrideActive
              ? {
                  ...serverItem,
                  email: override.email,
                  invitationStatus: override.invitationStatus,
                  emailCorrectedAfterSent: serverItem.emailCorrectedAfterSent || override.resendAvailable,
                }
              : serverItem;
            const status = describeInvitationStatus(item);
            const notRequired = isOnboardingNotRequired(item);
            const correctable = canCorrectEmail(item);
            const editable = canEditApplicantEmail(item);
            const blockedReason = emailCorrectionBlockedReason(item);
            const showResend =
              !resendDone[item.inboundCandidateId] &&
              ((overrideActive && override.resendAvailable) || canResendInvitation(item));
            const expandedForm = expanded[item.inboundCandidateId];
            const isExpanded = correctable && expandedForm === "missing";
            const isEditing = editable && expandedForm === "applicant" && item.email !== null;
            const detailsId = `invitation-correction-${item.inboundCandidateId}`;
            const hasName = Boolean(item.firstName?.trim() || item.lastName?.trim());
            const timestamp = invitationTimestamp(item);
            const notice = notices[item.inboundCandidateId];

            return (
              <Fragment key={item.inboundCandidateId}>
                <tr
                  data-record-id={item.inboundCandidateId}
                  className={`align-top ${notRequired ? NOT_REQUIRED_ROW : "hover:bg-brand-bg-secondary/60"}`}
                  data-not-required={notRequired ? "true" : undefined}
                >
                  <td className={`whitespace-nowrap px-4 py-3 text-brand-muted ${notRequired ? NOT_REQUIRED_ACCENT_CELL : ""}`}>
                    {formatGermanDateTime(item.discoveredAt)}
                  </td>
                  <td className="px-4 py-3">
                    {item.applicantId && hasName ? (
                      <Link
                        href={buildApplicantDetailHref(item.applicantId, { source: "invitations", page: 1 })}
                        className="font-medium text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
                      >
                        <HighlightedName text={formatApplicantName(item.firstName, item.lastName)} />
                      </Link>
                    ) : (
                      <span className="text-brand-muted">Name erst nach Import</span>
                    )}
                    <div className="mt-0.5 text-xs text-brand-muted">
                      {item.personalnummer ? `Personalnr. ${item.personalnummer}` : `zvoove-ID ${item.zvooveResourceId}`}
                    </div>
                  </td>
                  <td className="break-all px-4 py-3 text-brand-charcoal">
                    {item.email ?? item.correctedEmail ?? <span className="text-brand-muted">–</span>}
                    {!item.email && item.correctedEmail && (
                      <div className="mt-0.5 text-xs text-brand-muted">
                        im Office eingetragen{item.correctedByName ? ` von ${item.correctedByName}` : ""}
                      </div>
                    )}
                    {item.email && item.correctionKind === "applicant_email" && (
                      <div className="mt-0.5 text-xs text-brand-muted">
                        im Office korrigiert{item.correctedByName ? ` von ${item.correctedByName}` : ""}
                      </div>
                    )}
                    {editable && item.email && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpanded((current) => ({
                            ...current,
                            [item.inboundCandidateId]: isEditing ? undefined : "applicant",
                          }))
                        }
                        aria-expanded={isEditing}
                        aria-controls={detailsId}
                        className="mt-1 block text-sm font-medium text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
                      >
                        E-Mail korrigieren
                      </button>
                    )}
                    {blockedReason && <div className="mt-0.5 text-xs text-brand-muted">{blockedReason}</div>}
                  </td>
                  <td className="px-4 py-3">
                    <span
                      className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset ${TONE_STYLES[status.tone]}`}
                    >
                      {status.label}
                    </span>
                    <p className="mt-1 max-w-xs text-xs text-brand-muted">{status.explanation}</p>
                    <p className="mt-1 font-mono text-[11px] text-brand-muted">{formatInvitationTechnicalState(item)}</p>
                    {notice && (
                      <p
                        className={`mt-2 max-w-xs text-xs ${notice.tone === "success" ? "text-emerald-700" : "text-red-600"}`}
                        role={notice.tone === "success" ? "status" : "alert"}
                      >
                        {notice.message}
                      </p>
                    )}
                    {describeStagedReason(item) && (
                      <p className="mt-1 max-w-xs text-xs text-brand-muted">{describeStagedReason(item)}</p>
                    )}
                    {item.stagedReason && item.zvooveEntryDate && canReleaseOrDismissCandidate(item) && (
                      <p className="mt-0.5 max-w-xs text-xs text-brand-muted">
                        zvoove-Eintrag: {formatGermanDateTime(item.zvooveEntryDate)}
                      </p>
                    )}
                    {canReleaseOrDismissCandidate(item) && (
                      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
                        <button
                          type="button"
                          onClick={() => {
                            setDecisionError(null);
                            setDecision({ kind: "release", item });
                          }}
                          className="text-sm font-medium text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
                        >
                          Freigeben
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setDecisionError(null);
                            setDecision({ kind: "dismiss", item });
                          }}
                          className="text-sm font-medium text-brand-muted outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
                        >
                          Nicht erforderlich
                        </button>
                      </div>
                    )}
                    {canMarkOnboardingNotRequired(item) && (
                      <button
                        type="button"
                        onClick={() => {
                          setDecisionError(null);
                          setDecision({ kind: "not_required", item });
                        }}
                        className="mt-2 block text-sm font-medium text-brand-muted outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
                      >
                        Onboarding nicht erforderlich
                      </button>
                    )}
                    {correctable && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpanded((current) => ({
                            ...current,
                            [item.inboundCandidateId]: isExpanded ? undefined : "missing",
                          }))
                        }
                        aria-expanded={isExpanded}
                        aria-controls={detailsId}
                        className="mt-2 text-sm font-medium text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
                      >
                        {isExpanded ? "Abbrechen" : "E-Mail-Adresse eintragen"}
                      </button>
                    )}
                  </td>
                  <td className="px-4 py-3 text-brand-muted">
                    {timestamp ?? "–"}
                    {item.invitationAttemptCount !== null && item.invitationAttemptCount > 1 && (
                      <div className="mt-0.5 text-xs">{item.invitationAttemptCount} Versuche</div>
                    )}
                    {showResend && (
                      <div>
                        <ResendInvitationButton
                          inboundCandidateId={item.inboundCandidateId}
                          onResult={(result) => {
                            setNotices((current) => ({
                              ...current,
                              [item.inboundCandidateId]: result.success
                                ? { tone: "success", message: result.message }
                                : { tone: "error", message: result.error },
                            }));
                            if (result.success) {
                              setResendDone((current) => ({ ...current, [item.inboundCandidateId]: true }));
                            }
                          }}
                        />
                      </div>
                    )}
                    {item.applicantId && canSendInvitation(item) && (
                      <div>
                        <SendInvitationButton
                          applicantId={item.applicantId}
                          onResult={(result) =>
                            setNotices((current) => ({
                              ...current,
                              [item.inboundCandidateId]: result.success
                                ? { tone: "success", message: result.message }
                                : { tone: "error", message: result.error },
                            }))
                          }
                        />
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-brand-charcoal">{describeApplicantProgress(item)}</td>
                  <td className="px-4 py-3">
                    {canSendInvitationReminder(item) ? (
                      <InvitationReminderButton
                        inboundCandidateId={item.inboundCandidateId}
                        onResult={(result) =>
                          setNotices((current) => ({
                            ...current,
                            [item.inboundCandidateId]: result.success
                              ? { tone: "success", message: result.message }
                              : { tone: "error", message: result.error },
                          }))
                        }
                      />
                    ) : (
                      <span className="text-brand-muted">–</span>
                    )}
                  </td>
                </tr>
                {isExpanded && (
                  <tr id={detailsId} className="bg-brand-bg-secondary/40">
                    <td colSpan={COLUMN_COUNT} className="px-4 py-4">
                      <InvitationEmailCorrectionForm
                        inboundCandidateId={item.inboundCandidateId}
                        zvooveResourceId={item.zvooveResourceId}
                        currentCorrection={item.correctedEmail}
                        onResult={(result) => {
                          setNotices((current) => ({
                            ...current,
                            [item.inboundCandidateId]: result.success
                              ? { tone: "success", message: result.message }
                              : { tone: "error", message: result.error },
                          }));
                          if (result.success) {
                            setExpanded((current) => ({ ...current, [item.inboundCandidateId]: undefined }));
                          }
                        }}
                      />
                    </td>
                  </tr>
                )}
                {isEditing && item.email && (
                  <tr id={detailsId} className="bg-brand-bg-secondary/40">
                    <td colSpan={COLUMN_COUNT} className="px-4 py-4">
                      <ApplicantEmailCorrectionForm
                        inboundCandidateId={item.inboundCandidateId}
                        currentEmail={item.email}
                        invitationAlreadySent={item.invitationStatus === "sent"}
                        onCancel={() => setExpanded((current) => ({ ...current, [item.inboundCandidateId]: undefined }))}
                        onResult={(result) => {
                          setNotices((current) => ({
                            ...current,
                            [item.inboundCandidateId]: result.success
                              ? { tone: "success", message: result.message }
                              : { tone: "error", message: result.error },
                          }));
                          if (result.success) {
                            setEmailOverrides((current) => ({
                              ...current,
                              [item.inboundCandidateId]: {
                                baseEmail: serverItem.email,
                                email: result.email,
                                resendAvailable: result.resendAvailable,
                                // A blocked (invalid stored email) invitation becomes sendable again.
                                invitationStatus: item.invitationStatus === "blocked_data" ? "pending" : item.invitationStatus,
                              },
                            }));
                            setResendDone((current) => ({ ...current, [item.inboundCandidateId]: false }));
                            setExpanded((current) => ({ ...current, [item.inboundCandidateId]: undefined }));
                          }
                        }}
                      />
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
    <ConfirmDialog
      open={decision !== null}
      title={decision ? DECISION_COPY[decision.kind].title : ""}
      description={decision ? decisionDescription(decision) : ""}
      confirmLabel={decision ? DECISION_COPY[decision.kind].confirmLabel : ""}
      pendingLabel={decision ? DECISION_COPY[decision.kind].pendingLabel : ""}
      onCancel={() => {
        if (!decisionSubmitting) setDecision(null);
      }}
      onConfirm={confirmDecision}
      isSubmitting={decisionSubmitting}
      error={decisionError}
    />
    </>
  );
}
