"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { reloadPage } from "@/components/staff-edit/reload";

const REASON_MAX_LENGTH = 500;

type ArchiveApplicantResult = { success: true; message: string } | { success: false; error: string };

type ArchiveApplicantButtonProps = {
  applicantId: string;
  applicantName: string;
  /** The server action of the calling area (Office for not-yet-exported applicants, Lohn for exported ones). */
  action: (applicantId: string, reason: string) => Promise<ArchiveApplicantResult>;
};

/** "Archivieren": explicit confirmation with a mandatory reason (audit), loading state, double-submit guard. */
export function ArchiveApplicantButton({ applicantId, applicantName, action }: ArchiveApplicantButtonProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [archived, setArchived] = useState(false);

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
      setError("Bitte geben Sie einen Grund für die Archivierung an.");
      return;
    }
    setPending(true);
    setError(null);
    let result: ArchiveApplicantResult;
    try {
      result = await action(applicantId, reason);
    } catch {
      result = { success: false, error: "Die Archivierung ist fehlgeschlagen. Bitte versuchen Sie es erneut." };
    }
    setPending(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    setOpen(false);
    setReason("");
    // A full reload: a router.refresh() here was observed to never apply, leaving the old page (see reload.ts).
    setArchived(true);
    reloadPage();
  }

  return (
    <>
      <Button
        type="button"
        variant="secondary"
        aria-label={`${applicantName} archivieren`}
        disabled={archived}
        onClick={() => {
          setError(null);
          setOpen(true);
        }}
      >
        Archivieren
      </Button>
      <dialog
        ref={dialogRef}
        onClose={close}
        onCancel={close}
        className="w-full max-w-md rounded-2xl border border-brand-border p-0 backdrop:bg-black/30"
        aria-labelledby={`archive-dialog-title-${applicantId}`}
      >
        <div className="flex flex-col gap-4 p-6">
          <h2 id={`archive-dialog-title-${applicantId}`} className="text-lg font-semibold text-brand-charcoal">
            Bewerber:in archivieren?
          </h2>
          <p className="text-sm text-brand-muted">
            Die Person verschwindet aus den aktiven Office-Ansichten und ist im Archiv weiterhin auffindbar. Dokumente,
            Exportverlauf und zvoove-Verknüpfung bleiben unverändert. Mit Wiederherstellen (durch Lohn) oder neuer Office-Aktivität
            (z. B. nachgereichtes Dokument) wird sie wieder aktiv. Nach 30 Tagen im Archiv wird sie zur
            Aufbewahrungsprüfung übergeben; es wird nichts gelöscht.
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
              {pending ? "Wird archiviert…" : "Archivieren"}
            </Button>
          </div>
        </div>
      </dialog>
    </>
  );
}
