"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";

/**
 * Calls the given (already token-bound) Server Action directly from a
 * client onClick handler — the same invocation style this codebase
 * already uses for startOnboardingAction/requestApplicantRecoveryAction
 * (see components/start-form.tsx, components/recovery-form.tsx), and
 * the one actually proven to propagate a Set-Cookie response together
 * with the action's own redirect(). A plain HTML <form action={...}>
 * binding was tried first and did not reliably carry the cookie through
 * the resulting navigation in this app's Next.js/Turbopack setup — this
 * mirrors the mechanism this codebase already trusts instead of a new,
 * unverified one.
 *
 * `action` is a Server Action reference already bound to the specific
 * recovery token via `.bind(null, token)` in the parent Server
 * Component (see page.tsx) — Next.js encrypts bound closure arguments
 * before they cross to the client, so the raw token itself is never
 * present in this component's props, state, or any client-visible
 * payload; only an opaque, server-decryptable reference is.
 */
export function ContinueRecoveryButton({ action }: { action: () => Promise<void> }) {
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleClick = async () => {
    setIsSubmitting(true);
    await action();
  };

  return (
    <Button type="button" onClick={handleClick} disabled={isSubmitting} className="w-full sm:w-auto">
      Onboarding fortsetzen
    </Button>
  );
}
