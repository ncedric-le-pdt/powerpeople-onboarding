"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import {
  previewMissingDocumentsRequestAction,
  sendMissingDocumentsRequestAction,
} from "@/app/office/(dashboard)/applicants/[applicantId]/actions";
import type { MissingDocument } from "@/lib/applicants/reminder-service";

type MissingDocumentsRequestDialogProps = {
  applicantId: string;
};

type DialogState =
  | { phase: "loading" }
  | { phase: "preview"; missingDocuments: MissingDocument[] }
  | { phase: "sending"; missingDocuments: MissingDocument[] }
  | { phase: "sent" }
  | { phase: "error"; message: string };

/**
 * "Nachreichung anfordern" trigger + confirm dialog. Two server round
 * trips, deliberately never merged into one: opening the dialog only
 * *previews* the currently missing/rejected documents (read-only, no
 * side effect) so Office can see exactly what will be requested before
 * anything is sent (this ticket's own explicit requirement) —
 * confirming re-computes and actually sends via a second action call,
 * never trusting the preview's own list as what gets emailed.
 *
 * Same native <dialog> + ref-driven showModal()/close() pattern as
 * every other dialog in this codebase (RejectDocumentDialog,
 * ExportHistoryDialog) — full keyboard support comes from the platform.
 *
 * On success, router.refresh() re-runs the page's Server Component,
 * which reloads both the document list (a newly-open post-submission
 * upload row can now appear, see documents-form.tsx's own scoped
 * exception) and — once the applicant opens Kommunikationsverlauf —
 * the new history entry, exactly like every other Office mutation on
 * this page already does. No optimistic local mutation of either list
 * here.
 */
export function MissingDocumentsRequestDialog({ applicantId }: MissingDocumentsRequestDialogProps) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<DialogState>({ phase: "loading" });
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  async function handleOpen() {
    setOpen(true);
    setState({ phase: "loading" });
    const result = await previewMissingDocumentsRequestAction(applicantId);
    setState(
      result.success
        ? { phase: "preview", missingDocuments: result.missingDocuments }
        : { phase: "error", message: result.error },
    );
  }

  function handleClose() {
    setOpen(false);
  }

  async function handleConfirmSend() {
    if (state.phase !== "preview") return;
    setState({ phase: "sending", missingDocuments: state.missingDocuments });
    const result = await sendMissingDocumentsRequestAction(applicantId);
    if (!result.success) {
      setState({ phase: "error", message: result.error });
      return;
    }
    setState({ phase: "sent" });
    router.refresh();
  }

  return (
    <>
      <Button type="button" variant="secondary" onClick={handleOpen}>
        Nachreichung anfordern
      </Button>
      <dialog
        ref={dialogRef}
        onClose={handleClose}
        onCancel={handleClose}
        className="w-full max-w-md rounded-2xl border border-brand-border p-0 backdrop:bg-black/30"
        aria-labelledby="missing-documents-request-dialog-title"
      >
        <div className="flex flex-col gap-4 p-6">
          <div className="flex items-center justify-between gap-3">
            <h2
              id="missing-documents-request-dialog-title"
              className="text-lg font-semibold text-brand-charcoal"
            >
              Nachreichung anfordern
            </h2>
            <Button type="button" variant="secondary" onClick={handleClose}>
              Schließen
            </Button>
          </div>

          {state.phase === "loading" && <p className="text-sm text-brand-muted">Wird geladen …</p>}

          {state.phase === "error" && (
            <p role="alert" className="text-sm text-red-600">
              {state.message}
            </p>
          )}

          {state.phase === "sent" && (
            <p role="status" className="text-sm text-brand-charcoal">
              Die Nachreichung wurde angefordert. Die versendete E-Mail erscheint im Kommunikationsverlauf.
            </p>
          )}

          {(state.phase === "preview" || state.phase === "sending") && (
            <>
              <p className="text-sm text-brand-muted">Folgende Dokumente werden angefordert:</p>
              <ul className="flex flex-col gap-1.5 text-sm text-brand-charcoal">
                {state.missingDocuments.map((document) => (
                  <li key={document.requirementId}>{document.label}</li>
                ))}
              </ul>
              <div className="flex justify-end gap-3">
                <Button type="button" variant="secondary" onClick={handleClose} disabled={state.phase === "sending"}>
                  Abbrechen
                </Button>
                <Button type="button" onClick={handleConfirmSend} disabled={state.phase === "sending"}>
                  {state.phase === "sending" ? "Wird gesendet …" : "Nachreichung anfordern"}
                </Button>
              </div>
            </>
          )}
        </div>
      </dialog>
    </>
  );
}
