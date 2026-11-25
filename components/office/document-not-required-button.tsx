"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { TriangleAlert } from "lucide-react";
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
    <span
      role="group"
      aria-label={documentLabel ? `${documentLabel}: Nicht erforderlich bestätigen` : "Nicht erforderlich bestätigen"}
      data-testid="not-required-confirmation"
      className="flex w-full max-w-md flex-col gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950"
    >
      <span className="flex items-start gap-2">
        <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-700" aria-hidden={true} />
        <span className="font-medium leading-snug">
          Keine Erinnerungen mehr für dieses Dokument?
          <span className="mt-0.5 block font-normal text-amber-900">
            Es wird danach nicht mehr als fehlend gemeldet. Das Dokument selbst wird nicht verändert.
          </span>
        </span>
      </span>
      <span className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={confirm}
          disabled={pending}
          className="rounded-md bg-amber-900 px-3 py-1.5 font-medium text-white outline-none transition hover:bg-amber-950 focus-visible:ring-2 focus-visible:ring-amber-900 focus-visible:ring-offset-2 disabled:opacity-60"
        >
          {pending ? "Wird gespeichert…" : "Bestätigen"}
        </button>
        <button
          type="button"
          onClick={() => setConfirming(false)}
          disabled={pending}
          className="rounded-md border border-amber-400 bg-white px-3 py-1.5 font-medium text-amber-950 outline-none transition hover:bg-amber-100 focus-visible:ring-2 focus-visible:ring-amber-900 focus-visible:ring-offset-2 disabled:opacity-60"
        >
          Abbrechen
        </button>
      </span>
      {error && (
        <span role="alert" className="rounded-md border border-red-300 bg-red-50 px-2.5 py-1.5 font-medium text-red-800">
          {error}
        </span>
      )}
    </span>
  );
}
