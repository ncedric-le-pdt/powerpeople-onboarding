"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { BelehrungenInvitationDialog } from "@/components/office/belehrungen-invitation-dialog";
import { correctInvitationEmailAction, resolveUnknownSendAction } from "@/app/office/(dashboard)/belehrungen/actions";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import {
  INVITATION_EVENT_LABELS,
  INVITATION_KIND_LABELS,
  SEND_MODE_NOTICES,
  type BelehrungenSendMode,
  type InvitationKind,
  type InvitationState,
} from "@/lib/belehrungen/invitation-types";

type BelehrungenInvitationPanelProps = {
  applicantId: string;
  mode: BelehrungenSendMode;
  state: InvitationState;
};

function statusLabel(state: InvitationState): string {
  if (state.cycleStatus === "submitted") return "Abgegeben";
  if (state.cycleStatus === "in_progress") return "Noch offen";
  if (state.invitationStatus === "sent") return "Geschickt";
  if (state.invitationStatus === "pending") return "Zustellung nicht bestätigt";
  return "Exportiert – noch nicht eingeladen";
}

/**
 * Invitation section of the Belehrungen employee page: status, invitation
 * email (shown apart from the original), actions, history and the
 * WhatsApp placeholder. Every action goes through the review dialog or a
 * Server Action; nothing is sent from here directly.
 */
export function BelehrungenInvitationPanel({ applicantId, mode, state }: BelehrungenInvitationPanelProps) {
  const router = useRouter();
  const [dialogKind, setDialogKind] = useState<InvitationKind | null>(null);
  const [editing, setEditing] = useState(false);
  const [email, setEmail] = useState(state.invitationEmail ?? "");
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [isPending, startTransition] = useTransition();

  const started = state.cycleStatus === "in_progress" || state.cycleStatus === "submitted";
  const hasLive = state.invitationStatus !== null;
  const busy = state.sendInFlight || isPending;
  const disabled = mode === "off" || busy;
  const notice = SEND_MODE_NOTICES[mode];

  function handleResolve(sendId: string, resolution: "delivered" | "not_delivered") {
    if (isPending) return;
    startTransition(async () => {
      const result = await resolveUnknownSendAction({ applicantId, sendId, resolution });
      setFeedback({ ok: result.success, text: result.success ? result.message : result.error });
      router.refresh();
    });
  }

  function handleCorrect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isPending) return;
    startTransition(async () => {
      const result = await correctInvitationEmailAction(applicantId, email);
      setFeedback({ ok: result.success, text: result.success ? result.message : result.error });
      if (result.success) setEditing(false);
      router.refresh();
    });
  }

  return (
    <div className="flex flex-col gap-6" data-testid="invitation-panel">
      {notice && (
        <p role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
          {notice}
        </p>
      )}

      <section className="flex flex-col gap-3" aria-label="Einladung">
        <h2 className="text-base font-semibold text-brand-charcoal">Einladung</h2>
        <dl className="flex flex-col gap-2">
          <div className="flex items-baseline gap-3">
            <dt className="w-44 shrink-0 text-sm font-medium text-brand-muted">Status:</dt>
            <dd className="text-sm text-brand-charcoal" data-testid="invitation-status">{statusLabel(state)}</dd>
          </div>
          {state.invitedAt && (
            <div className="flex items-baseline gap-3">
              <dt className="w-44 shrink-0 text-sm font-medium text-brand-muted">Geschickt am:</dt>
              <dd className="text-sm text-brand-charcoal">{formatGermanDateTime(state.invitedAt)}</dd>
            </div>
          )}
          <div className="flex items-baseline gap-3">
            <dt className="w-44 shrink-0 text-sm font-medium text-brand-muted">Einladungs-E-Mail:</dt>
            <dd className="min-w-0 text-sm text-brand-charcoal [overflow-wrap:anywhere]" data-testid="invitation-email">
              {state.invitationEmail?.trim() ? state.invitationEmail : "–"}
            </dd>
          </div>
          {state.emailOverridden && (
            <div className="flex items-baseline gap-3">
              <dt className="w-44 shrink-0 text-sm font-medium text-brand-muted">Ursprüngliche E-Mail:</dt>
              <dd className="min-w-0 text-sm text-brand-charcoal [overflow-wrap:anywhere]" data-testid="original-email">
                {state.originalEmail?.trim() ? state.originalEmail : "–"}
                <span className="ml-2 text-xs text-brand-muted">
                  (korrigiert{state.emailChangedByName ? ` von ${state.emailChangedByName}` : ""}
                  {state.emailChangedAt ? ` am ${formatGermanDateTime(state.emailChangedAt)}` : ""})
                </span>
              </dd>
            </div>
          )}
        </dl>

        {state.sendInFlight && (
          <p role="status" className="text-sm text-brand-muted">Ein Versand läuft gerade. Bitte kurz warten.</p>
        )}
        {state.invitationStatus === "pending" && !state.sendInFlight && (
          <p role="status" className="text-sm text-amber-800">
            Die Zustellung der Einladung wurde nicht bestätigt. Der Mitarbeiter gilt nicht als „Geschickt“.
          </p>
        )}

        {state.unknownSends.length > 0 && (
          <div role="group" aria-label="Unklare Zustellung" className="flex flex-col gap-2 rounded-lg bg-amber-50 px-3 py-2" data-testid="unknown-sends">
            <p className="text-sm font-medium text-amber-900">
              Zustellung unklar: Der Versand wurde nicht bestätigt und wird nie automatisch wiederholt. Prüfen Sie
              Postfach bzw. Anbieter und bestätigen Sie das Ergebnis.
            </p>
            {state.unknownSends.map((send) => (
              <div key={send.sendId} className="flex flex-wrap items-center gap-3 text-sm text-amber-900">
                <span>
                  {INVITATION_KIND_LABELS[send.kind]} vom {formatGermanDateTime(send.at)}
                </span>
                <Button type="button" variant="secondary" disabled={isPending} onClick={() => handleResolve(send.sendId, "delivered")}>
                  Als zugestellt bestätigen
                </Button>
                <Button type="button" variant="secondary" disabled={isPending} onClick={() => handleResolve(send.sendId, "not_delivered")}>
                  Als nicht zugestellt bestätigen
                </Button>
              </div>
            ))}
          </div>
        )}

        <div className="flex flex-wrap gap-3">
          {!hasLive && !started && (
            <Button type="button" disabled={disabled} onClick={() => setDialogKind("initial")}>
              Belehrung senden
            </Button>
          )}
          {hasLive && !started && (
            <Button type="button" variant="secondary" disabled={disabled} onClick={() => setDialogKind("resend")}>
              Erneut senden
            </Button>
          )}
          {state.invitationStatus === "sent" && !started && (
            <Button type="button" variant="secondary" disabled={disabled} onClick={() => setDialogKind("reminder")}>
              Erinnerung senden
            </Button>
          )}
          {!editing && (
            <Button type="button" variant="secondary" disabled={isPending} onClick={() => setEditing(true)}>
              E-Mail korrigieren
            </Button>
          )}
          <span
            className="inline-flex items-center rounded-lg bg-brand-bg-secondary px-4 py-3 text-sm font-semibold text-brand-muted"
            data-testid="whatsapp-placeholder"
          >
            WhatsApp — Demnächst verfügbar
          </span>
        </div>

        {editing && (
          <form onSubmit={handleCorrect} className="flex flex-col gap-2" noValidate>
            <label htmlFor="invitation-email-input" className="text-sm font-medium text-brand-charcoal">
              Einladungs-E-Mail-Adresse
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id="invitation-email-input"
                type="email"
                autoComplete="off"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                disabled={isPending}
                className="w-full rounded-lg border border-brand-border px-3 py-2 text-sm text-brand-charcoal outline-none focus:border-brand-pink focus:ring-2 focus:ring-brand-pink/30 sm:max-w-sm"
              />
              <Button type="submit" disabled={isPending || email.trim().length === 0}>
                {isPending ? "Wird gespeichert …" : "Speichern"}
              </Button>
              <Button type="button" variant="secondary" disabled={isPending} onClick={() => setEditing(false)}>
                Abbrechen
              </Button>
            </div>
            <p className="text-xs text-brand-muted">
              Gilt nur für Belehrungs-Einladungen. Die E-Mail-Adresse der Bewerbung und zvoove bleiben unverändert.
              {hasLive ? " Ein bestehender Einladungslink wird dabei widerrufen." : ""}
            </p>
          </form>
        )}
        {feedback && (
          <p role={feedback.ok ? "status" : "alert"} className={feedback.ok ? "text-sm text-green-700" : "text-sm text-red-600"}>
            {feedback.text}
          </p>
        )}
      </section>

      <section className="flex flex-col gap-2" aria-label="Verlauf">
        <h2 className="text-base font-semibold text-brand-charcoal">Verlauf</h2>
        {state.events.length === 0 ? (
          <p className="text-sm text-brand-muted">Noch keine Einladungsereignisse.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-brand-border text-sm" data-testid="invitation-history">
            {state.events.map((event, index) => (
              <li key={`${event.createdAt}-${index}`} className="flex flex-wrap justify-between gap-x-4 gap-y-1 py-2">
                <span className="text-brand-charcoal">
                  {INVITATION_EVENT_LABELS[event.eventType]}
                  {event.mode === "preview" && <span className="ml-2 text-xs text-brand-muted">(Testmodus)</span>}
                </span>
                <span className="text-brand-muted">
                  {formatGermanDateTime(event.createdAt)}
                  {event.actorName ? ` · ${event.actorName}` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {dialogKind && (
        <BelehrungenInvitationDialog
          kind={dialogKind}
          applicantIds={[applicantId]}
          mode={mode}
          recipientEmail={state.invitationEmail}
          onClose={() => {
            setDialogKind(null);
            router.refresh();
          }}
        />
      )}
    </div>
  );
}
