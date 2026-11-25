"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/office/confirm-dialog";
import { restoreApplicantAction } from "@/app/lohn/(dashboard)/archive/actions";

type RestoreApplicantButtonProps = {
  applicantId: string;
  applicantName: string;
  /** "row" is the compact archive-list action; "detail" the full-size button. */
  variant?: "row" | "detail";
  /** Where to go after a successful restore (the detail page no longer exists for a restored person); default: refresh in place. */
  redirectTo?: string;
};

/** "Wiederherstellen" with confirmation, loading state and double-submit guard. */
export function RestoreApplicantButton({ applicantId, applicantName, variant = "row", redirectTo }: RestoreApplicantButtonProps) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    if (pending) return;
    setPending(true);
    setError(null);
    let result: Awaited<ReturnType<typeof restoreApplicantAction>>;
    try {
      result = await restoreApplicantAction(applicantId);
    } catch {
      result = { success: false, error: "Die Wiederherstellung ist fehlgeschlagen. Bitte versuchen Sie es erneut." };
    }
    setPending(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    setOpen(false);
    if (redirectTo) {
      router.push(redirectTo);
    } else {
      router.refresh();
    }
  }

  return (
    <span onClick={(event) => event.stopPropagation()}>
      {variant === "detail" ? (
        <Button type="button" variant="secondary" onClick={() => { setError(null); setOpen(true); }}>
          Wiederherstellen
        </Button>
      ) : (
        <button
          type="button"
          aria-label={`${applicantName} wiederherstellen`}
          onClick={() => { setError(null); setOpen(true); }}
          className="text-xs font-medium text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
        >
          Wiederherstellen
        </button>
      )}
      {open && (
        <ConfirmDialog
          open
          title="Aus dem Archiv wiederherstellen?"
          description="Die Person erscheint wieder in den Office-Ansichten gemäß ihrem Status. Einreichung, Dokumente, Exportverlauf und Verlauf bleiben unverändert; es wird kein Export gestartet und kein Formular erneut geöffnet. Das Archivierungsdatum wird zurückgesetzt."
          confirmLabel="Wiederherstellen"
          pendingLabel="Wird wiederhergestellt…"
          onCancel={() => !pending && setOpen(false)}
          onConfirm={confirm}
          isSubmitting={pending}
          error={error}
        />
      )}
    </span>
  );
}
