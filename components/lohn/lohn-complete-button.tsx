"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { completeReviewAction } from "@/app/lohn/(dashboard)/applicants/[applicantId]/actions";

type LohnCompleteButtonProps = {
  applicantId: string;
  /** The exported document versions currently on screen — only these are acknowledged. */
  seenDocumentIds: string[];
  /** Server-derived (lohn_get_review_progress): false while a current document is still unchecked. */
  canComplete: boolean;
  /** True once Lohn has completed this applicant before (state Nachreichung offen): wording changes, behavior does not. */
  alreadyCompletedBefore: boolean;
};

export function LohnCompleteButton({
  applicantId,
  seenDocumentIds,
  canComplete,
  alreadyCompletedBefore,
}: LohnCompleteButtonProps) {
  const router = useRouter();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function handleClick() {
    setError(null);
    setIsSubmitting(true);
    const result = await completeReviewAction(applicantId, seenDocumentIds);
    setIsSubmitting(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    setDone(true);
    router.refresh();
  }

  if (done) {
    return (
      <p role="status" className="text-sm font-medium text-emerald-700">
        Als erledigt markiert.
      </p>
    );
  }

  return (
    <div className="flex flex-col items-start gap-1.5 sm:items-end">
      <Button
        type="button"
        onClick={handleClick}
        disabled={isSubmitting || !canComplete}
        aria-describedby={canComplete ? undefined : "lohn-complete-blocked"}
      >
        {isSubmitting
          ? "Wird gespeichert…"
          : alreadyCompletedBefore
            ? "Neue Dokumente als erledigt markieren"
            : "Als erledigt markieren"}
      </Button>
      {!canComplete && (
        <p id="lohn-complete-blocked" className="text-sm text-brand-muted">
          Bitte prüfen Sie zuerst alle aktuellen Dokumente.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
