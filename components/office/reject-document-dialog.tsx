"use client";

import { useEffect, useRef, type FormEvent } from "react";
import { Button } from "@/components/ui/button";

type RejectDocumentDialogProps = {
  documentId: string;
  open: boolean;
  reason: string;
  onReasonChange: (value: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
  isSubmitting: boolean;
  error: string | null;
  /** Portal-specific information about where the reason goes; shown with the field. */
  recipientNotice?: string;
};

// Native <dialog> — showModal()/close() give focus trapping, Escape-to-
// close, and a backdrop for free, matching this project's existing
// preference for hand-built accessible primitives over a dependency
// (see components/ui/searchable-combobox.tsx's own precedent). Fully
// controlled by the caller (DocumentActions) rather than owning its own
// submission state, so this component can be rendered and tested in
// isolation without mocking any Server Action.
export function RejectDocumentDialog({
  documentId,
  open,
  reason,
  onReasonChange,
  onCancel,
  onSubmit,
  isSubmitting,
  error,
  recipientNotice,
}: RejectDocumentDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  // One dialog instance is mounted per document row (see
  // document-actions.tsx), so a static id would duplicate across rows —
  // duplicate ids break label association: `label[for=...]`/getByLabel
  // resolve to whichever element with that id is *first* in the DOM,
  // which isn't necessarily the open dialog (confirmed empirically:
  // this silently broke the E2E reject flow on any applicant with more
  // than one document row). Scoping both ids to documentId keeps every
  // row's label/textarea pairing unambiguous.
  const titleId = `reject-document-dialog-title-${documentId}`;
  const reasonId = `rejection-reason-${documentId}`;
  const noticeId = `rejection-reason-notice-${documentId}`;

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
      aria-labelledby={titleId}
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-4 p-6">
        <h2 id={titleId} className="text-lg font-semibold text-brand-charcoal">
          Dokument ablehnen
        </h2>

        <div className="flex flex-col gap-1.5">
          <label htmlFor={reasonId} className="text-sm font-medium text-brand-charcoal">
            Ablehnungsgrund
            <span className="text-red-600" aria-hidden="true">
              {" "}
              *
            </span>
          </label>
          <textarea
            id={reasonId}
            required
            rows={4}
            value={reason}
            onChange={(event) => onReasonChange(event.target.value)}
            disabled={isSubmitting}
            aria-describedby={recipientNotice ? noticeId : undefined}
            className="rounded-lg border border-brand-border px-4 py-2.5 text-brand-charcoal outline-none transition focus:border-brand-pink focus:ring-2 focus:ring-brand-pink/30 disabled:cursor-not-allowed disabled:opacity-60"
          />
          {recipientNotice && (
            <p id={noticeId} className="text-sm text-brand-muted">
              {recipientNotice}
            </p>
          )}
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
            Dokument ablehnen
          </Button>
        </div>
      </form>
    </dialog>
  );
}
