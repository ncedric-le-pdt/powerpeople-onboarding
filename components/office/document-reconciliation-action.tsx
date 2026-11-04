"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import {
  attestDocumentMissingInZvooveAction,
  attestReceiptMissingInZvooveAction,
  reconcileDocumentExportAction,
  reconcileReceiptExportAction,
} from "@/app/office/(dashboard)/applicants/[applicantId]/actions";
import { useApplicantExportState } from "@/components/office/applicant-export-state";
import type { OfficeDocumentReconciliationCode } from "@/lib/office/zvoove-export-service";
import { formatRemaining, getAttestationWindow } from "@/lib/office/attestation-window";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";

type DocumentReconciliationActionProps = {
  applicantId: string;
  /** The document id - or, with target "receipt", the Einreichungsnachweis' own id (used for element ids only). */
  documentId: string;
  /** What is reconciled: an applicant document (default) or the system-generated Einreichungsnachweis. */
  target?: "document" | "receipt";
  /** When the uncertain transfer was recorded (ISO). Without it the UI does not gate; the database decides. */
  uncertainSince?: string | null;
  /** Server time (ISO) the page was rendered at; corrects a wrong browser clock. */
  serverNow?: string | null;
  /**
   * Reports the outcome message to the document row, which keeps showing it
   * after a successful action has changed the row's status (this component
   * itself is no longer rendered then).
   */
  onNotice: (notice: ReconciliationNotice) => void;
};

const MIN_NOTE_LENGTH = 5;
const MAX_NOTE_LENGTH = 800;
/** After a server-side too_recent, keep the action disabled this long (the browser clock was ahead of the server). */
const TOO_RECENT_HOLD_MS = 30_000;

export type ReconciliationNotice = { message: string; tone: "success" | "info" | "error" };

const DIALOG_NOTICE_BOX = {
  success: "border-emerald-200 bg-emerald-50 text-emerald-800",
  info: "border-blue-200 bg-blue-50 text-blue-800",
  error: "border-red-200 bg-red-50 text-red-700",
} as const;

export const RECONCILIATION_NOTICE_STYLES = { success: "text-emerald-700", info: "text-blue-700", error: "text-red-600" } as const;

// Closed translation of the actions' results; the server never returns a
// raw error, resource id or Zvoove detail.
function describe(code: OfficeDocumentReconciliationCode): ReconciliationNotice {
  switch (code) {
    case "adopted_existing":
      return { message: "Die Datei wurde in zvoove gefunden und das Dokument als übertragen markiert. Es wird nicht erneut gesendet.", tone: "success" };
    case "released":
      return {
        message:
          "Ihre Bestätigung wurde gespeichert. Das Dokument kann jetzt über „Neue Dokumente an zvoove übertragen“ erneut gesendet werden. Vor dem Senden wird noch einmal geprüft, ob die Datei in zvoove liegt.",
        tone: "success",
      };
    case "no_match_found":
      return {
        message:
          "In der zvoove-Dateiliste wurde keine identische Datei gefunden. Das ist kein Beweis, dass sie fehlt (die Liste ist möglicherweise nicht vollständig). Es wurde nichts verändert. Prüfen Sie in zvoove oder lassen Sie sich das von einer Person mit zvoove-Zugriff bestätigen und verwenden Sie dann „Datei fehlt in zvoove“.",
        tone: "info",
      };
    case "not_releasable":
      return {
        message:
          "Zu diesem Versand ist in zvoove bereits eine Datei erfasst. Er kann nicht als „fehlt“ freigegeben werden. Bitte wenden Sie sich an einen Administrator.",
        tone: "error",
      };
    case "too_recent":
      return {
        message: "Der unklare Versand ist noch zu neu, um sicher beurteilt zu werden. Bitte versuchen Sie es in einigen Minuten erneut.",
        tone: "info",
      };
    case "unclear":
      return {
        message:
          "Der Abgleich war nicht eindeutig (zvoove nicht vollständig lesbar). Es wurde nichts verändert. Bitte versuchen Sie es später erneut oder wenden Sie sich an einen Administrator.",
        tone: "error",
      };
    case "not_reconcilable":
      return { message: "Dieses Dokument wartet nicht mehr auf einen Abgleich. Bitte laden Sie die Seite neu.", tone: "info" };
    case "concurrent_export":
      return { message: "Ein anderer Übertragungsvorgang läuft bereits. Bitte versuchen Sie es in Kürze erneut.", tone: "info" };
    case "not_authorized":
      return { message: "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.", tone: "error" };
    case "not_exported":
      return { message: "Dieser Bewerber wurde noch nicht an zvoove übertragen. Bitte laden Sie die Seite neu.", tone: "info" };
    case "invalid_request":
      return { message: "Bitte geben Sie eine Begründung an (mindestens 5 Zeichen) und bestätigen Sie die Aussage.", tone: "error" };
    case "export_unavailable":
      return { message: "Die Aktion ist derzeit nicht möglich. Bitte wenden Sie sich an einen Administrator.", tone: "error" };
    case "unexpected_error":
      return { message: "Es ist ein unerwarteter Fehler aufgetreten. Es wurde nichts verändert.", tone: "error" };
  }
  const _exhaustive: never = code;
  return _exhaustive;
}

type Mode = "search" | "attest";

/**
 * The two ways out of an uncertain Zvoove transfer. Neither sends anything
 * to Zvoove.
 *
 *  - "Mit zvoove abgleichen": the system reads Zvoove and, if it finds this
 *    exact file, marks the document as transferred. It never concludes
 *    that a file is missing.
 *  - "Datei fehlt in zvoove": Office attests that the file is not in
 *    Zvoove (checked it, or had it confirmed by someone with Zvoove
 *    access), with a reason. The attestation is stored with their user id
 *    and time, and releases the document for a normal retry.
 *
 * Shown only where the backend can enforce its checks (see
 * ReviewableDocumentRow).
 */
export function DocumentReconciliationAction({
  applicantId,
  documentId,
  target = "document",
  uncertainSince = null,
  serverNow = null,
  onNotice,
}: DocumentReconciliationActionProps) {
  const router = useRouter();
  const { reportExportStates } = useApplicantExportState();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<Mode | null>(null);
  const [note, setNote] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  // A refusal is shown inside the dialog, which stays open so it cannot be missed.
  const [dialogNotice, setDialogNotice] = useState<ReconciliationNotice | null>(null);
  // The browser clock is only a UX indication: it is corrected by the server time of the render
  // and, if the database still answers too_recent, held back until the server-side wait is over.
  const serverNowMs = serverNow ? new Date(serverNow).getTime() : Number.NaN;
  const clockOffsetRef = useRef(0);
  const [nowMs, setNowMs] = useState<number>(serverNowMs);
  const [heldUntilMs, setHeldUntilMs] = useState<number | null>(null);
  const [justUnlocked, setJustUnlocked] = useState(false);

  const windowInfo = Number.isNaN(serverNowMs) ? null : getAttestationWindow(uncertainSince, nowMs);
  const heldRemainingMs = heldUntilMs !== null ? Math.max(0, heldUntilMs - nowMs) : 0;
  const attestRemainingMs = windowInfo ? Math.max(windowInfo.remainingMs, heldRemainingMs) : 0;
  const attestLocked = attestRemainingMs > 0;

  // A fresh server render (router.refresh) brings a new reference time.
  const [syncedServerNowMs, setSyncedServerNowMs] = useState<number>(serverNowMs);
  if (!Object.is(syncedServerNowMs, serverNowMs)) {
    setSyncedServerNowMs(serverNowMs);
    setNowMs(serverNowMs);
  }
  useEffect(() => {
    if (!Number.isNaN(serverNowMs)) clockOffsetRef.current = serverNowMs - Date.now();
  }, [serverNowMs]);

  // Ticks only while a wait is running; the action enables itself when it ends.
  useEffect(() => {
    if (!attestLocked) return;
    const timer = setInterval(() => setNowMs(Date.now() + clockOffsetRef.current), 1000);
    return () => clearInterval(timer);
  }, [attestLocked]);

  const wasLockedRef = useRef(attestLocked);
  useEffect(() => {
    if (wasLockedRef.current && !attestLocked) setJustUnlocked(true);
    wasLockedRef.current = attestLocked;
  }, [attestLocked]);

  const noteId = `reconciliation-note-${documentId}`;
  const titleId = `reconciliation-title-${documentId}`;
  const confirmId = `reconciliation-confirm-${documentId}`;
  const trimmed = note.trim();
  const open = mode !== null;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  function openDialog(next: Mode) {
    if (next === "attest" && attestLocked) return;
    setConfirmed(false);
    setDialogNotice(null);
    setMode(next);
  }

  // Leaving the dialog keeps a refusal that would otherwise vanish with it (e.g. "nothing found") on the row.
  function closeDialog() {
    if (dialogNotice) onNotice(dialogNotice);
    setDialogNotice(null);
    setMode(null);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!mode) return;
    setIsSubmitting(true);
    setDialogNotice(null);
    let result;
    try {
      if (target === "receipt") {
        result =
          mode === "attest"
            ? await attestReceiptMissingInZvooveAction(applicantId, trimmed, confirmed)
            : await reconcileReceiptExportAction(applicantId, trimmed);
      } else {
        result =
          mode === "attest"
            ? await attestDocumentMissingInZvooveAction(applicantId, documentId, trimmed, confirmed)
            : await reconcileDocumentExportAction(applicantId, documentId, trimmed);
      }
    } catch {
      setIsSubmitting(false);
      setDialogNotice(describe("unexpected_error"));
      return;
    }
    setIsSubmitting(false);
    const notice = describe(result.code);
    if (result.documentState) {
      setDialogNotice(null);
      setMode(null);
      onNotice(notice);
      reportExportStates([result.documentState]);
      setNote("");
      router.refresh();
      return;
    }
    if (result.code === "too_recent") {
      // The database is authoritative: hold the action back for a short while even if our clock disagrees.
      setHeldUntilMs(Date.now() + clockOffsetRef.current + TOO_RECENT_HOLD_MS);
      setNowMs(Date.now() + clockOffsetRef.current);
    }
    setDialogNotice(notice);
  }

  const canSubmit = !isSubmitting && trimmed.length >= MIN_NOTE_LENGTH && (mode !== "attest" || (confirmed && !attestLocked));
  const waitId = `reconciliation-wait-${documentId}`;

  return (
    <div className="flex flex-col gap-2">
      {windowInfo && uncertainSince && (
        <div id={waitId} className="text-sm text-brand-muted" data-testid="reconciliation-wait">
          <p>
            Übertragung unklar seit {formatGermanDateTime(uncertainSince)}. „Datei fehlt in zvoove“ ist frühestens ab{" "}
            {formatGermanDateTime(windowInfo.unlocksAt.toISOString())} möglich.
          </p>
          {attestLocked ? (
            <p className="text-amber-800">
              Noch gesperrt: {formatRemaining(attestRemainingMs)} verbleibend. zvoove zeigt eine gerade gesendete Datei möglicherweise
              erst nach einigen Minuten an; eine zu frühe Freigabe könnte eine doppelte Datei erzeugen. „Mit zvoove abgleichen“ ist
              jederzeit möglich.
            </p>
          ) : (
            <p>Die Wartezeit ist abgelaufen.</p>
          )}
          <span role="status" className="sr-only">
            {justUnlocked && !attestLocked ? "„Datei fehlt in zvoove“ ist jetzt verfügbar." : ""}
          </span>
        </div>
      )}
      <div className="flex flex-wrap items-start gap-2">
        <Button type="button" variant="secondary" onClick={() => openDialog("search")} disabled={isSubmitting}>
          Mit zvoove abgleichen
        </Button>
        <Button
          type="button"
          variant="secondary"
          onClick={() => openDialog("attest")}
          disabled={isSubmitting || attestLocked}
          aria-describedby={attestLocked ? waitId : undefined}
        >
          Datei fehlt in zvoove
        </Button>
      </div>
      <dialog
        ref={dialogRef}
        onClose={closeDialog}
        onCancel={closeDialog}
        className="w-full max-w-md rounded-2xl border border-brand-border p-0 backdrop:bg-black/30"
        aria-labelledby={titleId}
      >
        <form onSubmit={handleSubmit} className="flex flex-col gap-4 p-6">
          <h2 id={titleId} className="text-lg font-semibold text-brand-charcoal">
            {mode === "attest" ? "Datei fehlt in zvoove" : "Mit zvoove abgleichen"}
          </h2>
          {mode === "attest" ? (
            <>
              <p className="text-sm text-brand-muted">
                Sie bestätigen, dass dieses Dokument in zvoove nicht vorhanden ist. Das System kann das nicht selbst sicher feststellen. Haben
                Sie keinen Zugriff auf zvoove, lassen Sie sich von einer Person mit zvoove-Zugriff bestätigen, dass die Datei dort fehlt.
                Es wird nichts an zvoove gesendet; das Dokument wird nur zum erneuten Senden freigegeben. Ihre Bestätigung wird mit Ihrem
                Namen und der Uhrzeit gespeichert.
              </p>
              <label htmlFor={confirmId} className="flex items-start gap-2 text-sm text-brand-charcoal">
                <input id={confirmId} type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} disabled={isSubmitting} />
                <span>Ich bestätige: Die Datei ist in zvoove nicht vorhanden.</span>
              </label>
            </>
          ) : (
            <p className="text-sm text-brand-muted">
              Es wird nichts an zvoove gesendet. Das System liest die Dateien in zvoove und prüft, ob dieses Dokument bereits dort liegt.
              Wird die Datei gefunden, gilt das Dokument als übertragen. Wird sie nicht gefunden, ändert sich nichts: Das System schließt
              nie selbst daraus, dass eine Datei fehlt.
            </p>
          )}
          <div className="flex flex-col gap-1.5">
            <label htmlFor={noteId} className="text-sm font-medium text-brand-charcoal">
              Begründung
              <span className="text-red-600" aria-hidden="true">
                {" "}
                *
              </span>
            </label>
            <textarea
              id={noteId}
              required
              rows={3}
              maxLength={MAX_NOTE_LENGTH}
              value={note}
              onChange={(event) => setNote(event.target.value)}
              disabled={isSubmitting}
              className="rounded-lg border border-brand-border px-4 py-2.5 text-brand-charcoal outline-none transition focus:border-brand-pink focus:ring-2 focus:ring-brand-pink/30 disabled:cursor-not-allowed disabled:opacity-60"
            />
          </div>
          {mode === "attest" && attestLocked && (
            <p className="text-sm text-amber-800" data-testid="reconciliation-dialog-wait">
              Noch gesperrt: {formatRemaining(attestRemainingMs)} verbleibend.
            </p>
          )}
          {dialogNotice && (
            <p
              role={dialogNotice.tone === "error" ? "alert" : "status"}
              data-testid="reconciliation-dialog-notice"
              className={`rounded-lg border px-3 py-2 text-sm ${DIALOG_NOTICE_BOX[dialogNotice.tone]}`}
            >
              {dialogNotice.message}
            </p>
          )}
          <div className="flex justify-end gap-3">
            <Button type="button" variant="secondary" onClick={closeDialog} disabled={isSubmitting}>
              Abbrechen
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {isSubmitting ? "Wird verarbeitet…" : mode === "attest" ? "Bestätigung speichern" : "Abgleich starten"}
            </Button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
