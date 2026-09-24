"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import {
  getExportHistoryAction,
  getZvooveExportHistoryAction,
} from "@/app/office/(dashboard)/applicants/[applicantId]/actions";
import type { OfficeExportHistoryEntry } from "@/lib/office/export-history-service";
import { formatZvooveAttemptStatusLabel, formatZvooveDocumentExportStatusLabel } from "@/lib/office/applicant-detail-labels";
import type { ZvooveExportAttemptEntry } from "@/lib/office/zvoove-export-history-service";

type ExportHistoryDialogProps = {
  applicantId: string;
};

type LoadState =
  | { status: "loading" }
  | { status: "loaded"; entries: OfficeExportHistoryEntry[]; zvooveError: string | null; zvooveAttempts: ZvooveExportAttemptEntry[] }
  | { status: "error"; message: string };

/** office_get_applicant_export_history already resolves generated_by to a name server-side — null only means the office account no longer resolves to one, never a raw id to fall back to. */
const UNKNOWN_OFFICE_USER_LABEL = "Unbekannt";

/**
 * "Exportverlauf" trigger + dialog (Part D), placed next to
 * ExportActions on the applicant detail page. Loaded fresh every time
 * the dialog opens (not preloaded with the rest of the page, unlike
 * ApplicantWorkflowSection's own always-visible Verlauf list) — a
 * history that can grow with every re-export benefits from a genuine
 * loading state on demand, rather than making every detail-page load
 * pay for data most visits never look at.
 *
 * Same native <dialog> + ref-driven showModal()/close() pattern as
 * ConfirmDialog elsewhere in this codebase — full keyboard support
 * (Escape closes it, focus is trapped) comes from the platform, not
 * from anything built here.
 */
export function ExportHistoryDialog({ applicantId }: ExportHistoryDialogProps) {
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
    const [result, zvooveResult] = await Promise.all([
      getExportHistoryAction(applicantId),
      getZvooveExportHistoryAction(applicantId),
    ]);
    if (!result.success) {
      setState({ status: "error", message: result.error });
      return;
    }
    setState({
      status: "loaded",
      entries: result.entries,
      zvooveAttempts: zvooveResult.success ? zvooveResult.entries : [],
      zvooveError: zvooveResult.success ? null : zvooveResult.error,
    });
  }

  function handleClose() {
    setOpen(false);
  }

  return (
    <>
      <Button type="button" variant="secondary" onClick={handleOpen}>
        Exportverlauf
      </Button>
      <dialog
        ref={dialogRef}
        onClose={handleClose}
        onCancel={handleClose}
        className="w-full max-w-xl rounded-2xl border border-brand-border p-0 backdrop:bg-black/30"
        aria-labelledby="export-history-dialog-title"
      >
        <div className="flex flex-col gap-4 p-6">
          <div className="flex items-center justify-between gap-3">
            <h2 id="export-history-dialog-title" className="text-lg font-semibold text-brand-charcoal">
              Exportverlauf
            </h2>
            <Button type="button" variant="secondary" onClick={handleClose}>
              Schließen
            </Button>
          </div>

          {state?.status === "loading" && (
            <p className="text-sm text-brand-muted" role="status">
              Exportverlauf wird geladen…
            </p>
          )}

          {state?.status === "error" && (
            <p role="alert" className="text-sm text-red-600">
              {state.message}
            </p>
          )}

          {state?.status === "loaded" && (
            <div className="flex max-h-[32rem] flex-col gap-5 overflow-y-auto text-sm">
              <section className="flex flex-col gap-3">
                <h3 className="text-sm font-semibold text-brand-charcoal">Dokumentenexport</h3>
                {state.entries.length === 0 ? (
                  <p className="text-sm text-brand-muted">Für diesen Bewerber wurde noch kein Export erstellt.</p>
                ) : (
                  <ul className="flex flex-col gap-3">
                    {state.entries.map((entry) => (
                      <li key={entry.exportId} className="rounded-lg border border-brand-border p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium text-brand-charcoal">{formatGermanDateTime(entry.generatedAt)}</span>
                          <span className="text-xs text-brand-muted">Version {entry.exportVersion}</span>
                        </div>
                        <p className="mt-1 break-all text-brand-muted">{entry.generatedFilename}</p>
                        <p className="mt-1 text-xs text-brand-muted">
                          Erstellt von: {entry.generatedByName ?? UNKNOWN_OFFICE_USER_LABEL}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="flex flex-col gap-3 border-t border-brand-border pt-4">
                <h3 className="text-sm font-semibold text-brand-charcoal">zvoove-Übertragung</h3>
                {state.zvooveError && (
                  <p role="alert" className="text-sm text-red-600">
                    {state.zvooveError}
                  </p>
                )}
                {!state.zvooveError && state.zvooveAttempts.length === 0 && (
                  <p className="text-sm text-brand-muted">Für diesen Bewerber wurde noch keine zvoove-Übertragung versucht.</p>
                )}
                {!state.zvooveError && state.zvooveAttempts.length > 0 && (
                  <ul className="flex flex-col gap-3">
                    {state.zvooveAttempts.map((attempt) => (
                      <li key={attempt.attemptId} className="rounded-lg border border-brand-border p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium text-brand-charcoal">{formatGermanDateTime(attempt.createdAt)}</span>
                          <span className="text-xs font-medium text-brand-charcoal">
                            {formatZvooveAttemptStatusLabel(attempt.status)}
                          </span>
                        </div>
                        <p className="mt-1 text-xs text-brand-muted">Personalnummer: {attempt.personalnummer}</p>
                        {attempt.errorCode && (
                          <p className="mt-1 text-xs text-red-600">Fehlercode: {attempt.errorCode}</p>
                        )}
                        {attempt.documents.length > 0 && (
                          <ul className="mt-2 flex flex-col gap-1.5 border-t border-brand-border pt-2">
                            {attempt.documents.map((doc) => (
                              <li key={doc.documentExportId} className="text-xs text-brand-muted">
                                <span className="font-medium text-brand-charcoal">{doc.documentTypeLabel}</span>
                                {" · "}
                                {doc.route}
                                {" · "}
                                {formatZvooveDocumentExportStatusLabel(doc.status)}
                                {doc.errorHttpStatus !== null && ` · HTTP-Status: ${doc.errorHttpStatus}`}
                                {doc.errorCode && ` · Fehlercode: ${doc.errorCode}`}
                              </li>
                            ))}
                          </ul>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          )}
        </div>
      </dialog>
    </>
  );
}
