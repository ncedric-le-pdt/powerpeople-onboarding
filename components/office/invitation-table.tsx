"use client";

import { Fragment, useState } from "react";
import Link from "next/link";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import {
  canCorrectEmail,
  canSendInvitation,
  describeApplicantProgress,
  describeInvitationStatus,
  formatInvitationTechnicalState,
  type InvitationStatusTone,
} from "@/lib/office/invitation-labels";
import type { OfficeInvitationListItem } from "@/lib/office/invitations-service";
import { InvitationEmailCorrectionForm } from "@/components/office/invitation-email-correction-form";
import { SendInvitationButton } from "@/components/office/send-invitation-button";

type RowNotice = { tone: "success" | "error"; message: string };

type InvitationTableProps = {
  items: OfficeInvitationListItem[];
};

const COLUMN_COUNT = 6;

const TONE_STYLES: Record<InvitationStatusTone, string> = {
  success: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  neutral: "bg-brand-bg-secondary text-brand-charcoal ring-brand-border",
  warning: "bg-orange-50 text-orange-700 ring-orange-200",
  danger: "bg-red-50 text-red-700 ring-red-200",
};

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
 * every other row only shows its state — there is deliberately no
 * "send again" control.
 */
export function InvitationTable({ items }: InvitationTableProps) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [notices, setNotices] = useState<Record<string, RowNotice>>({});

  return (
    <div className="overflow-x-auto rounded-2xl border border-brand-border bg-white">
      <table className="w-full min-w-[960px] text-left text-sm">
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
          </tr>
        </thead>
        <tbody className="divide-y divide-brand-border">
          {items.map((item) => {
            const status = describeInvitationStatus(item);
            const correctable = canCorrectEmail(item);
            const isExpanded = correctable && expanded[item.inboundCandidateId] === true;
            const detailsId = `invitation-correction-${item.inboundCandidateId}`;
            const hasName = Boolean(item.firstName?.trim() || item.lastName?.trim());
            const timestamp = invitationTimestamp(item);
            const notice = notices[item.inboundCandidateId];

            return (
              <Fragment key={item.inboundCandidateId}>
                <tr className="align-top hover:bg-brand-bg-secondary/60">
                  <td className="whitespace-nowrap px-4 py-3 text-brand-muted">{formatGermanDateTime(item.discoveredAt)}</td>
                  <td className="px-4 py-3">
                    {item.applicantId && hasName ? (
                      <Link
                        href={`/office/applicants/${item.applicantId}`}
                        className="font-medium text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
                      >
                        {formatApplicantName(item.firstName, item.lastName)}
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
                    {correctable && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpanded((current) => ({ ...current, [item.inboundCandidateId]: !isExpanded }))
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
                            setExpanded((current) => ({ ...current, [item.inboundCandidateId]: false }));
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
  );
}
