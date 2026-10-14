"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { retryReceiptGenerationAction } from "@/app/office/(dashboard)/applicants/[applicantId]/actions";

type ReceiptRetryButtonProps = {
  applicantId: string;
  label: string;
  /** Called with the committed state after a successful action, so the row shows it without waiting for a refresh. */
  onResult?: (state: "pending" | "generating" | "failed" | "finalized" | "not_available") => void;
};

/** Small client island: asks the server to (re)generate the receipt, then refreshes the page data. */
export function ReceiptRetryButton({ applicantId, label, onResult }: ReceiptRetryButtonProps) {
  const router = useRouter();
  const [isRunning, setIsRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleClick() {
    setError(null);
    setIsRunning(true);
    const result = await retryReceiptGenerationAction(applicantId);
    setIsRunning(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    onResult?.(result.state);
    router.refresh();
  }

  return (
    <div className="flex flex-col items-end gap-1.5">
      <Button type="button" variant="secondary" onClick={handleClick} disabled={isRunning}>
        {isRunning ? "Wird erstellt…" : label}
      </Button>
      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
