"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  getInvitationTargetsAction,
  sendInvitationsAction,
  type SendInvitationsActionResult,
} from "@/app/office/(dashboard)/belehrungen/actions";
import { formatApplicantName } from "@/lib/office/applicant-labels";
import {
  SEND_MODE_NOTICES,
  INVITATION_OUTCOME_LABELS,
  type BelehrungenSendMode,
  type InvitationKind,
  type InvitationTarget,
} from "@/lib/belehrungen/invitation-types";

type BelehrungenInvitationDialogProps = {
  kind: InvitationKind;
  applicantIds: string[];
  mode: BelehrungenSendMode;
  /** Resend / reminder: the address that would receive it (shown instead of a target list). */
  recipientEmail?: string | null;
  /** Called once a result is shown and the dialog is closed, so the page can refresh. */
  onClose: (changed: boolean) => void;
};

const TITLES: Record<InvitationKind, string> = {
  initial: "Belehrung senden",
  resend: "Einladung erneut senden",
  reminder: "Erinnerung senden",
};

const SKIP_LABELS: Record<string, string> = {
  not_eligible: "Belehrung bereits begonnen oder abgegeben",
  already_invited: "Bereits eingeladen",
  missing_email: "Keine E-Mail-Adresse",
  invalid_email: "Ungültige E-Mail-Adresse",
  historical: "Historisch (Papier): nur einzeln und mit Bestätigung",
};

/**
 * Review-and-confirm dialog for single and bulk invitations. Mounted only
 * while open. The request key is created once per mount, so every retry
 * or double submit of this one confirmation carries the same key and the
 * database turns the repeat into a no-op. The confirm button is disabled
 * (and a ref blocks re-entry) while a request runs.
 */
export function BelehrungenInvitationDialog({
  kind,
  applicantIds,
  mode,
  recipientEmail,
  onClose,
}: BelehrungenInvitationDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const submittingRef = useRef(false);
  const [requestKey] = useState(() => crypto.randomUUID());
  const [targets, setTargets] = useState<InvitationTarget[] | null>(kind === "initial" ? null : []);
  const [notFoundCount, setNotFoundCount] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isSubmitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<SendInvitationsActionResult | null>(null);
  const [historicalAck, setHistoricalAck] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  useEffect(() => {
    if (kind !== "initial") return;
    let cancelled = false;
    void getInvitationTargetsAction(applicantIds).then((response) => {
      if (cancelled) return;
      if (response.success) {
        setTargets(response.targets);
        setNotFoundCount(response.notFoundCount);
      } else {
        setLoadError(response.error);
        setTargets([]);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [kind, applicantIds]);

  // A historical (paper) employee is only ever invited alone and with an explicit confirmation; in a bulk the
  // database refuses them anyway, so they are shown as skipped here.
  const singleHistorical =
    kind === "initial" && applicantIds.length === 1 && (targets ?? []).length === 1 && (targets ?? [])[0].isHistorical;
  const allowedTargets = (targets ?? []).filter((target) => !target.isHistorical || singleHistorical);
  const eligible = allowedTargets.filter((target) => target.eligibility === "ok");
  const skipped = (targets ?? []).filter((target) => !eligible.includes(target));
  const skipReason = (target: InvitationTarget) =>
    target.eligibility === "ok" && target.isHistorical ? "historical" : target.eligibility;
  const sendCount = kind === "initial" ? eligible.length : 1;
  const nameById = new Map((targets ?? []).map((t) => [t.applicantId, formatApplicantName(t.firstName, t.lastName)]));

  async function handleConfirm() {
    if (submittingRef.current || result) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const response = await sendInvitationsAction({
        // Only the reviewed, eligible employees are submitted.
        applicantIds: kind === "initial" ? eligible.map((target) => target.applicantId) : applicantIds,
        kind,
        requestKey,
        ...(singleHistorical && mode === "live" ? { historicalConfirmed: historicalAck } : {}),
      });
      setResult(response);
    } catch {
      setResult({ success: false, error: "Die Aktion konnte nicht ausgeführt werden. Bitte versuchen Sie es erneut." });
    } finally {
      setSubmitting(false);
    }
  }

  function close() {
    dialogRef.current?.close();
    onClose(result?.success === true && result.summary.successful > 0);
  }

  const notice = SEND_MODE_NOTICES[mode];
  const canConfirm = mode !== "off" && !isSubmitting && !result && targets !== null && sendCount > 0 && (!singleHistorical || mode !== "live" || historicalAck);

  return (
    <dialog
      ref={dialogRef}
      onCancel={(event) => {
        event.preventDefault();
        if (!isSubmitting) close();
      }}
      className="w-full max-w-lg rounded-2xl border border-brand-border p-0 backdrop:bg-black/30"
      aria-labelledby="belehrungen-invitation-dialog-title"
    >
      <div className="flex max-h-[85vh] flex-col gap-4 overflow-y-auto p-6">
        <h2 id="belehrungen-invitation-dialog-title" className="text-lg font-semibold text-brand-charcoal">
          {TITLES[kind]}
        </h2>

        {notice && (
          <p role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900" data-testid="send-mode-notice">
            {notice}
          </p>
        )}

        {!result && kind === "initial" && (
          <div className="flex flex-col gap-3" data-testid="invitation-review">
            {targets === null ? (
              <p className="text-sm text-brand-muted">Empfänger werden geprüft …</p>
            ) : (
              <>
                <p className="text-sm text-brand-charcoal">
                  <strong>{applicantIds.length}</strong> Mitarbeiter ausgewählt ·{" "}
                  <strong data-testid="eligible-count">{eligible.length}</strong> werden eingeladen ·{" "}
                  <strong data-testid="skipped-count">{skipped.length + notFoundCount}</strong> übersprungen
                </p>
                {singleHistorical && mode === "preview" && (
                  <p
                    role="status"
                    className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"
                    data-testid="historical-preview-notice"
                  >
                    Historisch (Papier): Dieser Mitarbeiter wurde vor dem Start der digitalen Belehrung exportiert und hat die
                    Belehrung bereits auf Papier unterschrieben. Die Vorschau versendet nichts. Für einen echten Versand ist die
                    ausdrückliche Bestätigung in diesem Dialog erforderlich.
                  </p>
                )}
                {singleHistorical && mode === "live" && (
                  <label
                    className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"
                    data-testid="historical-confirmation"
                  >
                    <input
                      type="checkbox"
                      checked={historicalAck}
                      onChange={(event) => setHistoricalAck(event.target.checked)}
                      className="mt-0.5 size-4 accent-brand-pink"
                    />
                    <span>
                      Historisch (Papier): Dieser Mitarbeiter wurde vor dem Start der digitalen Belehrung exportiert und hat die
                      Belehrung bereits auf Papier unterschrieben. Ich bestätige, dass ich ihn trotzdem digital einladen möchte.
                    </span>
                  </label>
                )}
                {eligible.length > 0 && (
                  <ul className="flex flex-col gap-1 text-sm text-brand-charcoal" aria-label="Empfänger">
                    {eligible.map((target) => (
                      <li key={target.applicantId} className="flex flex-wrap justify-between gap-x-3">
                        <span>{formatApplicantName(target.firstName, target.lastName)}</span>
                        <span className="text-brand-muted [overflow-wrap:anywhere]">{target.recipientEmail}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {(skipped.length > 0 || notFoundCount > 0) && (
                  <ul className="flex flex-col gap-1 text-sm" aria-label="Übersprungen">
                    {skipped.map((target) => (
                      <li key={target.applicantId} className="flex flex-wrap justify-between gap-x-3 text-red-700">
                        <span>{formatApplicantName(target.firstName, target.lastName)}</span>
                        <span>{SKIP_LABELS[skipReason(target)] ?? skipReason(target)}</span>
                      </li>
                    ))}
                    {notFoundCount > 0 && (
                      <li className="text-red-700">{notFoundCount} Mitarbeiter nicht gefunden</li>
                    )}
                  </ul>
                )}
              </>
            )}
            {loadError && (
              <p role="alert" className="text-sm text-red-600">
                {loadError}
              </p>
            )}
          </div>
        )}

        {!result && kind !== "initial" && (
          <p className="text-sm text-brand-charcoal">
            {kind === "resend"
              ? "Ein neuer Link wird an die Einladungs-E-Mail gesendet. Der bisherige Link bleibt gültig, bis die neue E-Mail angenommen wurde."
              : "Eine Erinnerung mit einem neuen Link wird gesendet."}
            {recipientEmail && (
              <>
                {" "}
                Empfänger: <span className="font-medium [overflow-wrap:anywhere]">{recipientEmail}</span>
              </>
            )}
          </p>
        )}

        {result && !result.success && (
          <p role="alert" className="text-sm text-red-600">
            {result.error}
          </p>
        )}

        {result?.success && (
          <div className="flex flex-col gap-3" data-testid="invitation-result" aria-live="polite">
            <p className="text-sm font-medium text-brand-charcoal">
              {result.summary.successful} erfolgreich · {result.summary.skipped} übersprungen · {result.summary.failed}{" "}
              fehlgeschlagen
            </p>
            <ul className="flex flex-col gap-1 text-sm">
              {result.rows.map((row) => (
                <li key={row.applicantId} className="flex flex-wrap justify-between gap-x-3 text-brand-charcoal">
                  <span>{nameById.get(row.applicantId) ?? "Mitarbeiter"}</span>
                  <span>{row.message || INVITATION_OUTCOME_LABELS[row.outcome]}</span>
                </li>
              ))}
            </ul>
            {result.preview && (
              <details className="rounded-lg border border-brand-border p-3 text-sm">
                <summary className="cursor-pointer font-medium">Vorschau der E-Mail (nicht versendet)</summary>
                <p className="mt-2 font-medium">{result.preview.subject}</p>
                <pre className="mt-1 whitespace-pre-wrap font-sans text-xs text-brand-muted">{result.preview.text}</pre>
              </details>
            )}
          </div>
        )}

        <div className="flex justify-end gap-3">
          {result ? (
            <Button type="button" onClick={close}>
              Schließen
            </Button>
          ) : (
            <>
              <Button type="button" variant="secondary" onClick={close} disabled={isSubmitting}>
                Abbrechen
              </Button>
              <Button type="button" onClick={handleConfirm} disabled={!canConfirm}>
                {isSubmitting
                  ? "Wird verarbeitet …"
                  : mode === "preview"
                    ? `Vorschau erzeugen (${sendCount}) – kein Versand`
                    : kind === "initial"
                      ? `${sendCount} Einladung${sendCount === 1 ? "" : "en"} senden`
                      : TITLES[kind]}
              </Button>
            </>
          )}
        </div>
      </div>
    </dialog>
  );
}
