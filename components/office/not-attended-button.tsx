"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { markNotAttendedAction } from "@/app/office/(dashboard)/applicants/actions";

type NotAttendedButtonProps = {
  applicantId: string;
  applicantName: string;
  /** "prominent" is the detail page's full-size button; "link" is the compact list-row text button. */
  variant?: "link" | "prominent";
};

/**
 * "Nicht angetreten" — used in the applicant list row and at the bottom of
 * the detail page; both call the same server action. Two-step inline
 * confirmation. After success the page refreshes and the server renders the
 * "Nicht angetreten" status instead of this button.
 */
export function NotAttendedButton({ applicantId, applicantName, variant = "link" }: NotAttendedButtonProps) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    if (pending) return;
    setPending(true);
    setError(null);
    let result: Awaited<ReturnType<typeof markNotAttendedAction>>;
    try {
      result = await markNotAttendedAction(applicantId);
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

  const prominent = variant === "prominent";

  if (!confirming) {
    return (
      <button
        type="button"
        onClick={() => setConfirming(true)}
        aria-label={`${applicantName} als nicht angetreten markieren`}
        className={
          prominent
            ? "inline-flex w-full items-center justify-center rounded-lg bg-brand-charcoal px-6 py-3 font-semibold text-white outline-none transition hover:bg-brand-charcoal/90 focus-visible:ring-2 focus-visible:ring-brand-charcoal focus-visible:ring-offset-2 sm:w-auto"
            : "text-xs font-medium text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
        }
      >
        Nicht angetreten
      </button>
    );
  }

  return (
    <span className={prominent ? "flex flex-col gap-1 text-sm" : "flex flex-col gap-1 text-xs"}>
      <span className="text-brand-muted">Keine Erinnerungen mehr, Daten bleiben erhalten.</span>
      <span className="flex gap-3">
        <button type="button" onClick={confirm} disabled={pending} className="font-medium text-brand-pink hover:underline disabled:opacity-50">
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
