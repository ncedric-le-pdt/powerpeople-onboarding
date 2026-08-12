"use client";

import { useEffect, useRef, type FormEvent } from "react";
import { Button } from "@/components/ui/button";

type ClarificationDialogProps = {
  open: boolean;
  reason: string;
  onReasonChange: (value: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
  isSubmitting: boolean;
  error: string | null;
};

// Reason-form dialog for in_review -> clarification_required — the only
// workflow transition that needs more than a confirmation (Ticket 5.13.4
// §7/§16). Same native <dialog> pattern as RejectDocumentDialog (Ticket
// 5.13.3); a single static element id is safe here since exactly one
// instance of this component exists per page (the Workflow card is not
// per-row).
export function ClarificationDialog({
  open,
  reason,
  onReasonChange,
  onCancel,
  onSubmit,
  isSubmitting,
  error,
}: ClarificationDialogProps) {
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

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onSubmit();
  }

  const trimmedReason = reason.trim();

  return (
    <dialog
      ref={dialogRef}
      onClose={onCancel}
      onCancel={onCancel}
      className="w-full max-w-md rounded-2xl border border-brand-border p-0 backdrop:bg-black/30"
      aria-labelledby="clarification-dialog-title"
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-4 p-6">
        <h2 id="clarification-dialog-title" className="text-lg font-semibold text-brand-charcoal">
          Rückfrage stellen
        </h2>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="clarification-reason" className="text-sm font-medium text-brand-charcoal">
            Rückfragegrund
            <span className="text-red-600" aria-hidden="true">
              {" "}
              *
            </span>
          </label>
          <textarea
            id="clarification-reason"
            required
            rows={4}
            value={reason}
            onChange={(event) => onReasonChange(event.target.value)}
            disabled={isSubmitting}
            className="rounded-lg border border-brand-border px-4 py-2.5 text-brand-charcoal outline-none transition focus:border-brand-pink focus:ring-2 focus:ring-brand-pink/30 disabled:cursor-not-allowed disabled:opacity-60"
          />
        </div>

        {error && (
          <p role="alert" className="text-sm text-red-600">
            {error}
          </p>
        )}

        <div className="flex justify-end gap-3">
          <Button type="button" variant="secondary" onClick={onCancel} disabled={isSubmitting}>
            Abbrechen
          </Button>
          <Button type="submit" disabled={isSubmitting || trimmedReason === ""}>
            {isSubmitting ? "Wird gesendet…" : "Rückfrage senden"}
          </Button>
        </div>
      </form>
    </dialog>
  );
}
