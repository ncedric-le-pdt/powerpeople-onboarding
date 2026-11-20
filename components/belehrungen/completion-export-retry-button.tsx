"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { retryBelehrungCompletionExportAction } from "@/app/office/(dashboard)/belehrungen/actions";

/** Asks the server to queue the zvoove transfer of the Belehrungsnachweis again, then refreshes the page data. */
export function CompletionExportRetryButton({ applicantId }: { applicantId: string }) {
  const router = useRouter();
  const [isRunning, setIsRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleClick() {
    setError(null);
    setIsRunning(true);
    const result = await retryBelehrungCompletionExportAction(applicantId);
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
        {isRunning ? "Wird eingeplant…" : "Übertragung erneut versuchen"}
      </Button>
      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
