"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { submitBelehrungenAction } from "@/app/belehrungen/actions";
import {
  CONFIRMATION_CHECKBOX_LABEL,
  CONFIRMATION_DECLARATION,
  PORTAL_PATHS,
  SUBMIT_BUTTON_LABEL,
  type ActionResult,
} from "@/lib/belehrungen/portal-types";
import type { SubmitResult } from "@/lib/belehrungen/portal-service";

const FAILURE_TEXT: Record<string, string> = {
  not_confirmed: "Bitte bestätige die Angaben mit dem Kontrollkästchen.",
  incomplete: "Es sind noch nicht beide Belehrungen abgeschlossen.",
  error: "Das Absenden hat nicht geklappt. Bitte versuche es erneut.",
};

type ReviewFormProps = {
  /** Injected for tests; defaults to the Server Action. */
  submit?: (confirmed: boolean) => Promise<ActionResult<SubmitResult>>;
  canSubmit: boolean;
};

/**
 * Final confirmation. The checkbox is mandatory in the UI and is validated
 * again by the Server Action and by the database. The button is enabled
 * only while both Belehrungen are complete; a second click while the request
 * runs is ignored, and a repeated submission is harmless server-side.
 */
export function ReviewForm({ submit = submitBelehrungenAction, canSubmit }: ReviewFormProps) {
  const router = useRouter();
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const handleSubmit = async () => {
    // The button state is not the only gate: a submit event (e.g. Enter) must not bypass it.
    if (busy || !canSubmit || !confirmed) return;
    setBusy(true);
    setFailure(null);
    const result = await submit(confirmed);
    if (result.ok) {
      router.push(PORTAL_PATHS.done);
      return;
    }
    setBusy(false);
    if (result.reason === "session") {
      router.push(`${PORTAL_PATHS.invalid}?grund=sitzung`);
      return;
    }
    setFailure(FAILURE_TEXT[result.reason] ?? FAILURE_TEXT.error);
  };

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void handleSubmit();
      }}
    >
      <p className="rounded-lg bg-brand-bg-secondary p-4 text-brand-charcoal">{CONFIRMATION_DECLARATION}</p>
      <label className="flex cursor-pointer items-start gap-3 text-brand-charcoal">
        <input
          type="checkbox"
          name="confirm"
          className="mt-1 h-5 w-5 shrink-0 accent-brand-pink"
          checked={confirmed}
          onChange={(event) => setConfirmed(event.target.checked)}
        />
        <span>{CONFIRMATION_CHECKBOX_LABEL}</span>
      </label>
      <div role="status" aria-live="polite" className="text-sm font-semibold text-red-800">
        {failure}
      </div>
      <Button type="submit" disabled={!canSubmit || !confirmed || busy} className="w-full sm:w-auto sm:self-start">
        {busy ? "Wird gesendet …" : SUBMIT_BUTTON_LABEL}
      </Button>
      {!canSubmit && (
        <p className="text-sm text-brand-muted">Das Absenden ist möglich, sobald beide Belehrungen bestanden sind.</p>
      )}
    </form>
  );
}
