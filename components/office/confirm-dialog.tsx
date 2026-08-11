"use client";

import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";

type ConfirmDialogProps = {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  pendingLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
  isSubmitting: boolean;
  error: string | null;
};

// Generic confirm/cancel dialog for every non-destructive, non-reason
// workflow transition (Prüfung starten, Freigeben, Korrektur erhalten
// bestätigen, Erneut prüfen, Exportbereit markieren) — Ticket 5.13.4 §16
// requires *some* deliberate confirmation step for every transition, not
// silent one-click buttons, but only clarification_required additionally
// needs a reason field (see ClarificationDialog). Exactly one instance
// of this component ever exists per page (the Workflow card is a single,
// not per-row, section), so unlike RejectDocumentDialog's per-document-
// row instances, a single static element id here is safe — no
// duplicate-id collision is possible.
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  pendingLabel,
  onCancel,
  onConfirm,
  isSubmitting,
  error,
}: ConfirmDialogProps) {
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

  return (
    <dialog
      ref={dialogRef}
      onClose={onCancel}
      onCancel={onCancel}
      className="w-full max-w-md rounded-2xl border border-brand-border p-0 backdrop:bg-black/30"
      aria-labelledby="workflow-confirm-dialog-title"
    >
      <div className="flex flex-col gap-4 p-6">
        <h2 id="workflow-confirm-dialog-title" className="text-lg font-semibold text-brand-charcoal">
          {title}
        </h2>
        <p className="text-sm text-brand-muted">{description}</p>
        {error && (
          <p role="alert" className="text-sm text-red-600">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-3">
          <Button type="button" variant="secondary" onClick={onCancel} disabled={isSubmitting}>
            Abbrechen
          </Button>
          <Button type="button" onClick={onConfirm} disabled={isSubmitting}>
            {isSubmitting ? pendingLabel : confirmLabel}
          </Button>
        </div>
      </div>
    </dialog>
  );
}
