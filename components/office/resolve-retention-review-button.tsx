"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { resolveRetentionReviewAction } from "@/app/office/(dashboard)/archive/actions";

const NOTE_MAX_LENGTH = 500;

type ResolveRetentionReviewButtonProps = {
  applicantId: string;
  applicantName: string;
};

/**
 * "Prüfung abschließen": an explicit decision with a mandatory note (recorded with actor and time).
 * The person stays in Archiv; only the review and its own system hold are closed. Nothing is deleted.
 */
export function ResolveRetentionReviewButton({ applicantId, applicantName }: ResolveRetentionReviewButtonProps) {
  const router = useRouter();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
    if (note.trim() === "") {
      setError("Bitte geben Sie eine Begründung für den Abschluss der Prüfung an.");
      return;
    }
    setPending(true);
    setError(null);
    let result: Awaited<ReturnType<typeof resolveRetentionReviewAction>>;
    try {
      result = await resolveRetentionReviewAction(applicantId, note);
    } catch {
      result = { success: false, error: "Der Abschluss der Prüfung ist fehlgeschlagen. Bitte versuchen Sie es erneut." };
    }
    setPending(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    setOpen(false);
    setNote("");
    router.refresh();
  }

  return (
    <>
      <button
        type="button"
        aria-label={`Prüfung für ${applicantName} abschließen`}
        onClick={() => {
          setError(null);
          setOpen(true);
        }}
        className="text-xs font-medium text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
      >
        Prüfung abschließen
      </button>
      <dialog
        ref={dialogRef}
        onClose={close}
        onCancel={close}
        className="w-full max-w-md rounded-2xl border border-brand-border p-0 backdrop:bg-black/30"
        aria-labelledby={`review-dialog-title-${applicantId}`}
      >
        <div className="flex flex-col gap-4 p-6">
          <h2 id={`review-dialog-title-${applicantId}`} className="text-lg font-semibold text-brand-charcoal">
            Aufbewahrungsprüfung abschließen?
          </h2>
          <p className="text-sm text-brand-muted">
            Die Person bleibt im Archiv und verschwindet aus der Aufbewahrungsliste. Ihre Entscheidung wird mit Namen,
            Zeitpunkt und Begründung protokolliert, auch wenn Unterlagen weiterhin fehlen. Die Prüfungssperre dieser
            Prüfung wird aufgehoben; rechtliche Sperren bleiben bestehen. Es wird nichts gelöscht und der Abschluss
            ist keine Freigabe zur Löschung.
          </p>
          <label className="flex flex-col gap-1 text-sm font-medium text-brand-charcoal">
            Begründung (Pflichtfeld)
            <textarea
              value={note}
              onChange={(event) => setNote(event.target.value)}
              maxLength={NOTE_MAX_LENGTH}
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
              {pending ? "Wird gespeichert…" : "Prüfung abschließen"}
            </Button>
          </div>
        </div>
      </dialog>
    </>
  );
}
