"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { retryBelehrungCompletionAction } from "@/app/office/(dashboard)/belehrungen/actions";

/** Asks the server to (re)generate the completion PDF, then refreshes the page data. */
export function CompletionRetryButton({ applicantId }: { applicantId: string }) {
  const router = useRouter();
  const [isRunning, setIsRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleClick() {
    setError(null);
    setIsRunning(true);
    const result = await retryBelehrungCompletionAction(applicantId);
    setIsRunning(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    router.refresh();
  }

  return (
    <div className="flex flex-col items-start gap-1.5">
      <Button type="button" variant="secondary" onClick={handleClick} disabled={isRunning}>
        {isRunning ? "Wird erstellt…" : "Belehrungsnachweis erneut erstellen"}
      </Button>
      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
