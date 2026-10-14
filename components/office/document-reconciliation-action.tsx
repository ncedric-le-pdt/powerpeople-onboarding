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

type DocumentReconciliationActionProps = {
  applicantId: string;
  /** The document id - or, with target "receipt", the Einreichungsnachweis' own id (used for element ids only). */
  documentId: string;
  /** What is reconciled: an applicant document (default) or the system-generated Einreichungsnachweis. */
  target?: "document" | "receipt";
  /**
   * Reports the outcome message to the document row, which keeps showing it
   * after a successful action has changed the row's status (this component
   * itself is no longer rendered then).
   */
  onNotice: (notice: ReconciliationNotice) => void;
};

const MIN_NOTE_LENGTH = 5;
const MAX_NOTE_LENGTH = 800;

export type ReconciliationNotice = { message: string; tone: "success" | "info" | "error" };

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
  onNotice,
}: DocumentReconciliationActionProps) {
  const router = useRouter();
  const { reportExportStates } = useApplicantExportState();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<Mode | null>(null);
  const [note, setNote] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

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
    setConfirmed(false);
    setMode(next);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!mode) return;
    setIsSubmitting(true);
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
      setMode(null);
      onNotice(describe("unexpected_error"));
      return;
    }
    setIsSubmitting(false);
    setMode(null);
    onNotice(describe(result.code));
    if (result.documentState) {
      reportExportStates([result.documentState]);
      setNote("");
      router.refresh();
    }
  }

  const canSubmit = !isSubmitting && trimmed.length >= MIN_NOTE_LENGTH && (mode !== "attest" || confirmed);

  return (
    <div className="flex flex-wrap items-start gap-2">
      <Button type="button" variant="secondary" onClick={() => openDialog("search")} disabled={isSubmitting}>
        Mit zvoove abgleichen
      </Button>
      <Button type="button" variant="secondary" onClick={() => openDialog("attest")} disabled={isSubmitting}>
        Datei fehlt in zvoove
      </Button>
      <dialog
        ref={dialogRef}
        onClose={() => setMode(null)}
        onCancel={() => setMode(null)}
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
          <div className="flex justify-end gap-3">
            <Button type="button" variant="secondary" onClick={() => setMode(null)} disabled={isSubmitting}>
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
