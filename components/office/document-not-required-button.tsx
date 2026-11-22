"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { markDocumentNotRequiredAction } from "@/app/office/(dashboard)/applicants/[applicantId]/actions";

type DocumentNotRequiredButtonProps = {
  applicantId: string;
  requirementId: string;
  /** Distinguishes several buttons in one list (Aktualisierung queue); the detail page omits it. */
  documentLabel?: string;
};

/**
 * "Nicht erforderlich" for one document requirement. Two-step inline
 * confirmation (the decision is not reversible from here). Changes no
 * document; it only stops reminders for this requirement.
 */
export function DocumentNotRequiredButton({ applicantId, requirementId, documentLabel }: DocumentNotRequiredButtonProps) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    if (pending) return;
    setPending(true);
    setError(null);
    let result: Awaited<ReturnType<typeof markDocumentNotRequiredAction>>;
    try {
      result = await markDocumentNotRequiredAction(applicantId, requirementId);
    } catch {
      result = { success: false, error: "Die Aktion konnte nicht ausgeführt werden. Bitte versuchen Sie es erneut." };
    }
    setPending(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    setConfirming(false);
    router.refresh();
  }

  if (!confirming) {
    return (
      <button
        type="button"
        onClick={() => setConfirming(true)}
        aria-label={documentLabel ? `${documentLabel} als nicht erforderlich markieren` : undefined}
        className="rounded-md border border-brand-border bg-brand-bg-secondary px-2.5 py-1 text-sm font-medium text-brand-muted outline-none transition hover:bg-brand-border/60 hover:text-brand-charcoal focus-visible:ring-2 focus-visible:ring-brand-muted focus-visible:ring-offset-1"
      >
        Nicht erforderlich
      </button>
    );
  }

  return (
    <span className="flex flex-col gap-1 text-sm">
      <span className="text-brand-muted">Keine Erinnerungen mehr für dieses Dokument?</span>
      <span className="flex gap-3">
        <button type="button" onClick={confirm} disabled={pending} className="font-medium text-brand-charcoal hover:underline disabled:opacity-50">
          {pending ? "Wird gespeichert…" : "Bestätigen"}
        </button>
        <button type="button" onClick={() => setConfirming(false)} disabled={pending} className="text-brand-muted hover:underline">
          Abbrechen
        </button>
      </span>
      {error && (
        <span role="alert" className="text-red-600">
          {error}
        </span>
      )}
    </span>
  );
}
