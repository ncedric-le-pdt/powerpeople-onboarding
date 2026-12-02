"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { reloadPage } from "@/components/staff-edit/reload";
import { resolveBelehrungTransferErrorAction } from "@/app/office/(dashboard)/belehrungen/actions";
import type { BelehrungTransferKind } from "@/lib/office/belehrungen-types";

const REASON_MAX_LENGTH = 500;

type Props = {
  kind: BelehrungTransferKind;
  exportId: string;
  /** What is being closed, for the accessible name and the dialog text (no personal data beyond the name the row shows). */
  subject: string;
};

/**
 * "Erledigt" on one Übertragungsfehler (Administrators only; the page does not render it for anyone else and the
 * server action and the database refuse everyone else as well). Confirmation with a mandatory reason, loading
 * state, double-submit guard.
 */
export function ResolveTransferErrorButton({ kind, exportId, subject }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  function close() {
    if (pending) return;
    setOpen(false);
  }

  async function confirm() {
    if (pending) return;
    if (reason.trim() === "") {
      setError("Bitte geben Sie einen Grund für die Erledigung an.");
      return;
    }
    setPending(true);
    setError(null);
    let result: Awaited<ReturnType<typeof resolveBelehrungTransferErrorAction>>;
    try {
      result = await resolveBelehrungTransferErrorAction({ kind, exportId, reason });
    } catch {
      result = { success: false, error: "Die Aktion konnte nicht ausgeführt werden. Bitte versuchen Sie es erneut." };
    }
    setPending(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    setOpen(false);
    setReason("");
    setDone(true);
    reloadPage();
  }

  const titleId = `resolve-transfer-title-${exportId}`;
  return (
    <>
      <Button
        type="button"
        variant="secondary"
        aria-label={`Übertragungsfehler ${subject} als erledigt markieren`}
        data-testid="resolve-transfer-error"
        disabled={done}
        onClick={() => {
          setError(null);
          setOpen(true);
        }}
      >
        Erledigt
      </Button>
      <dialog
        ref={dialogRef}
        onClose={close}
        onCancel={close}
        className="w-full max-w-md rounded-2xl border border-brand-border p-0 backdrop:bg-black/30"
        aria-labelledby={titleId}
      >
        <div className="flex flex-col gap-4 p-6">
          <h2 id={titleId} className="text-lg font-semibold text-brand-charcoal">
            Übertragungsfehler als erledigt markieren?
          </h2>
          <p className="text-sm text-brand-muted">
            {subject}: Der Eintrag verschwindet aus der Liste und wird nicht mehr automatisch oder manuell erneut
            übertragen. Er gilt <strong>nicht</strong> als an zvoove übertragen. Der ursprüngliche Fehler, die Versuche
            und Ihr Grund bleiben im Verlauf erhalten. Der Status der Person ändert sich nicht.
          </p>
          <label className="flex flex-col gap-1 text-sm font-medium text-brand-charcoal">
            Grund (Pflichtfeld)
            <textarea
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              maxLength={REASON_MAX_LENGTH}
              rows={3}
              disabled={pending}
              className="rounded-xl border border-brand-border px-3 py-2 text-sm font-normal outline-none focus-visible:ring-2 focus-visible:ring-brand-pink"
            />
          </label>
          {error && (
            <p role="alert" className="text-sm text-red-600">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={close} disabled={pending}>
              Abbrechen
            </Button>
            <Button type="button" onClick={confirm} disabled={pending}>
              {pending ? "Wird gespeichert…" : "Als erledigt markieren"}
            </Button>
          </div>
        </div>
      </dialog>
    </>
  );
}
