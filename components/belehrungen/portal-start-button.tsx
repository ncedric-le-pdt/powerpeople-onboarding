"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";

/**
 * Calls the token-bound Server Action from a click handler — the same
 * invocation style as components/onboarding/continue-recovery-button.tsx,
 * which is the one proven to carry a Set-Cookie together with the action's
 * own redirect().
 */
export function PortalStartButton({ action }: { action: () => Promise<void> }) {
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleClick = async () => {
    setIsSubmitting(true);
    await action();
  };

  return (
    <Button type="button" onClick={handleClick} disabled={isSubmitting} className="w-full sm:w-auto">
      Belehrungen öffnen
    </Button>
  );
}
