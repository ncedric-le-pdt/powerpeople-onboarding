"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { markNotAttendedAction } from "@/app/office/(dashboard)/applicants/actions";

type NotAttendedButtonProps = {
  applicantId: string;
  applicantName: string;
};

/**
 * "Nicht angetreten" — used in the applicant list row and at the bottom of
 * the detail page; both call the same server action. Two-step inline
 * confirmation. After success the page refreshes and the server renders the
 * "Nicht angetreten" status instead of this button.
 */
export function NotAttendedButton({ applicantId, applicantName }: NotAttendedButtonProps) {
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

  if (!confirming) {
    return (
      <button
        type="button"
        onClick={() => setConfirming(true)}
        aria-label={`${applicantName} als nicht angetreten markieren`}
        className="text-xs font-medium text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
      >
        Nicht angetreten
      </button>
    );
  }

  return (
    <span className="flex flex-col gap-1 text-xs">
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
