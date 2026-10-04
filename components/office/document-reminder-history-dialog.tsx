"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  formatDocumentReminderStatusLabel,
  formatDocumentReminderTriggeredBy,
  formatGermanDateTime,
} from "@/lib/office/applicant-labels";
import { getDocumentReminderHistoryAction } from "@/app/office/(dashboard)/applicants/[applicantId]/actions";
import type { OfficeDocumentReminderEntry } from "@/lib/office/document-reminder-service";

type DocumentReminderHistoryDialogProps = {
  applicantId: string;
};

type LoadState =
  | { status: "loading" }
  | { status: "loaded"; entries: OfficeDocumentReminderEntry[] }
  | { status: "error"; message: string };

function reminderTypeLabel(entry: OfficeDocumentReminderEntry): string {
  if (entry.reminderType === "automatic_reminder") {
    return "Automatische Erinnerung";
  }
  if (entry.reminderType === "invitation_reminder") {
    return `Einladungs-Erinnerung von ${formatDocumentReminderTriggeredBy(entry.reminderType, entry.sentByName)}`;
  }
  return `Nachreichung angefordert von ${formatDocumentReminderTriggeredBy(entry.reminderType, entry.sentByName)}`;
}

/**
 * "Kommunikationsverlauf" trigger + dialog, placed next to
 * MissingDocumentsRequestDialog on the applicant detail page. Same
 * on-demand-load-per-open, native <dialog> pattern as
 * ExportHistoryDialog — loaded fresh every time it opens rather than
 * preloaded with the rest of the page, for the identical reason that
 * component's own comment already gives (a history that grows with
 * every reminder shouldn't make every detail-page load pay for data
 * most visits never look at).
 */
export function DocumentReminderHistoryDialog({ applicantId }: DocumentReminderHistoryDialogProps) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<LoadState | null>(null);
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
    setState({ status: "loading" });
    const result = await getDocumentReminderHistoryAction(applicantId);
    setState(result.success ? { status: "loaded", entries: result.entries } : { status: "error", message: result.error });
  }

  function handleClose() {
    setOpen(false);
  }

  return (
    <>
      <Button type="button" variant="secondary" onClick={handleOpen}>
        Kommunikationsverlauf
      </Button>
      <dialog
        ref={dialogRef}
        onClose={handleClose}
        onCancel={handleClose}
        className="w-full max-w-lg rounded-2xl border border-brand-border p-0 backdrop:bg-black/30"
        aria-labelledby="document-reminder-history-dialog-title"
      >
        <div className="flex flex-col gap-4 p-6">
          <div className="flex items-center justify-between gap-3">
            <h2
              id="document-reminder-history-dialog-title"
              className="text-lg font-semibold text-brand-charcoal"
            >
              Kommunikationsverlauf
            </h2>
            <Button type="button" variant="secondary" onClick={handleClose}>
              Schließen
            </Button>
          </div>

          {state?.status === "loading" && (
            <p className="text-sm text-brand-muted" role="status">
              Kommunikationsverlauf wird geladen…
            </p>
          )}

          {state?.status === "error" && (
            <p role="alert" className="text-sm text-red-600">
              {state.message}
            </p>
          )}

          {state?.status === "loaded" && state.entries.length === 0 && (
            <p className="text-sm text-brand-muted">
              Für diese:n Bewerber:in wurde noch keine Erinnerung oder Nachreichung angefordert.
            </p>
          )}

          {state?.status === "loaded" && state.entries.length > 0 && (
            <ul className="flex max-h-96 flex-col gap-3 overflow-y-auto text-sm">
              {state.entries.map((entry) => (
                <li key={entry.reminderId} className="rounded-lg border border-brand-border p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-brand-charcoal">{formatGermanDateTime(entry.createdAt)}</span>
                    <span
                      className={
                        entry.reminderType === "invitation_reminder"
                          ? "rounded-full bg-sky-50 px-2 py-0.5 text-xs font-medium text-sky-700"
                          : "text-xs text-brand-muted"
                      }
                    >
                      {reminderTypeLabel(entry)}
                    </span>
                  </div>
                  <p className="mt-1 text-brand-muted">An: {entry.recipientEmail}</p>
                  {entry.reminderType !== "invitation_reminder" && (
                    <p className="mt-1 text-xs text-brand-muted">
                      Angeforderte Dokumente: {entry.missingDocumentLabels.join(", ")}
                    </p>
                  )}
                  {entry.status !== "sent" && (
                    <p className="mt-1 text-xs font-medium text-amber-700">
                      Status: {formatDocumentReminderStatusLabel(entry.status)}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </dialog>
    </>
  );
}
