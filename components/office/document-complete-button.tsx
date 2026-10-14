"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { completeDocumentRequirementAction } from "@/app/office/(dashboard)/applicants/[applicantId]/actions";

type DocumentCompleteButtonProps = {
  applicantId: string;
  requirementId: string;
  documentLabel: string;
};

/**
 * "Erledigt" for one outstanding Nachreichung (Aktualisierung list). Two-step
 * inline confirmation. Office received the document another way; this closes
 * only this requirement, creates no document and keeps all history.
 */
export function DocumentCompleteButton({ applicantId, requirementId, documentLabel }: DocumentCompleteButtonProps) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    if (pending) return;
    setPending(true);
    setError(null);
    let result: Awaited<ReturnType<typeof completeDocumentRequirementAction>>;
    try {
      result = await completeDocumentRequirementAction(applicantId, requirementId);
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
        aria-label={`${documentLabel} als erledigt markieren`}
        className="rounded-md border border-brand-border bg-white px-2.5 py-1 text-xs font-medium text-brand-charcoal outline-none transition hover:bg-brand-bg-secondary focus-visible:ring-2 focus-visible:ring-brand-charcoal focus-visible:ring-offset-1"
      >
        Erledigt
      </button>
    );
  }

  return (
    <span role="group" aria-label={`${documentLabel} als erledigt markieren`} className="flex flex-col gap-1 text-xs">
      <span className="text-brand-muted">
        {documentLabel} als erledigt markieren? Es werden keine Erinnerungen mehr dafür gesendet.
      </span>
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
