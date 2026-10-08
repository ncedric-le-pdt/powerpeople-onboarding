"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { StaffHistoryActionResult } from "@/lib/staff-edit/action-types";
import type { StaffHistoryEvent } from "@/lib/staff-edit/history";

type ChangeHistoryDialogProps = {
  applicantId: string;
  loadHistory: (applicantId: string) => Promise<StaffHistoryActionResult>;
};

type LoadState =
  | { status: "loading" }
  | { status: "loaded"; events: StaffHistoryEvent[] }
  | { status: "error"; message: string };

/**
 * "Änderungsverlauf" trigger + on-demand dialog (per applicant). Loaded fresh
 * every time it opens, like the Exportverlauf and Kommunikationsverlauf
 * dialogs. One saved Bearbeiten section = one event card listing exactly the
 * fields that changed, newest first. IBAN / Steuer-ID values arrive already
 * masked; the Sozialversicherungsnummer only reads "geändert".
 */
export function ChangeHistoryDialog({ applicantId, loadHistory }: ChangeHistoryDialogProps) {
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
    const result = await loadHistory(applicantId);
    setState(
      result.success ? { status: "loaded", events: result.events } : { status: "error", message: result.error },
    );
  }

  function handleClose() {
    setOpen(false);
  }

  return (
    <>
      <Button type="button" variant="secondary" onClick={handleOpen}>
        Änderungsverlauf
      </Button>
      <dialog
        ref={dialogRef}
        onClose={handleClose}
        onCancel={handleClose}
        className="w-full max-w-xl rounded-2xl border border-brand-border p-0 backdrop:bg-black/30"
        aria-labelledby="change-history-dialog-title"
      >
        <div className="flex flex-col gap-4 p-6">
          <div className="flex items-center justify-between gap-3">
            <h2 id="change-history-dialog-title" className="text-lg font-semibold text-brand-charcoal">
              Änderungsverlauf
            </h2>
            <Button type="button" variant="secondary" onClick={handleClose}>
              Schließen
            </Button>
          </div>

          {state?.status === "loading" && (
            <p role="status" className="text-sm text-brand-muted">
              Änderungsverlauf wird geladen…
            </p>
          )}
          {state?.status === "error" && (
            <p role="alert" className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">
              {state.message}
            </p>
          )}
          {state?.status === "loaded" && state.events.length === 0 && (
            <p className="text-sm text-brand-muted">Keine Änderungen erfasst.</p>
          )}
          {state?.status === "loaded" && state.events.length > 0 && (
            <ol className="flex max-h-[60vh] flex-col gap-4 overflow-y-auto" aria-label="Änderungen">
              {state.events.map((event) => (
                <li key={event.id} className="flex flex-col gap-2 rounded-xl border border-brand-border p-4">
                  <div className="flex flex-col gap-0.5">
                    <p className="text-sm font-medium text-brand-charcoal">{formatGermanDateTime(event.createdAt)}</p>
                    <p className="text-sm text-brand-muted">
                      {event.actorName} · {event.actorRoleLabel}
                    </p>
                  </div>
                  <dl className="flex flex-col gap-1.5">
                    {event.fields.map((field) => (
                      <div key={field.label} className="flex flex-col gap-0.5">
                        <dt className="text-xs text-brand-muted">{field.label}</dt>
                        <dd className="break-words text-sm text-brand-charcoal">
                          {field.changedOnly ? (
                            <>{field.label} geändert</>
                          ) : (
                            <>
                              {field.previous} <span aria-label="geändert zu">→</span> {field.next}
                            </>
                          )}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </li>
              ))}
            </ol>
          )}
        </div>
      </dialog>
    </>
  );
}
