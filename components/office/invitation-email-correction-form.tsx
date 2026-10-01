"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import {
  correctInboundEmailAction,
  type CorrectInboundEmailActionResult,
} from "@/app/office/(dashboard)/invitations/actions";

type InvitationEmailCorrectionFormProps = {
  inboundCandidateId: string;
  zvooveResourceId: string;
  /** The currently effective Office correction, if any — prefilled so a resubmit re-triggers the import. */
  currentCorrection: string | null;
  /** Receives the action's result; the table shows it on the row, so it survives the row leaving email_missing. */
  onResult: (result: CorrectInboundEmailActionResult) => void;
};

/**
 * Inline "E-Mail-Adresse eintragen" form for one email_missing candidate.
 * The submit button is disabled while the Server Action runs, so a
 * double click never sends two requests. The action itself never sends
 * an email — see correctInboundEmailAction.
 */
export function InvitationEmailCorrectionForm({
  inboundCandidateId,
  zvooveResourceId,
  currentCorrection,
  onResult,
}: InvitationEmailCorrectionFormProps) {
  const router = useRouter();
  const [email, setEmail] = useState(currentCorrection ?? "");
  const [isPending, startTransition] = useTransition();
  const inputId = `invitation-email-${inboundCandidateId}`;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isPending) return;
    startTransition(async () => {
      const result = await correctInboundEmailAction(inboundCandidateId, email);
      onResult(result);
      // Refresh either way: a rejection can also mean the row's state
      // changed underneath us (e.g. already imported).
      router.refresh();
    });
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-2" noValidate>
      <label htmlFor={inputId} className="text-sm font-medium text-brand-charcoal">
        E-Mail-Adresse für Kandidat {zvooveResourceId}
      </label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          id={inputId}
          type="email"
          autoComplete="off"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          disabled={isPending}
          className="w-full rounded-lg border border-brand-border px-3 py-2 text-sm text-brand-charcoal outline-none focus:border-brand-pink focus:ring-2 focus:ring-brand-pink/30 sm:max-w-sm"
        />
        <button
          type="submit"
          disabled={isPending || email.trim().length === 0}
          className="inline-flex items-center justify-center rounded-lg bg-brand-pink px-4 py-2 text-sm font-semibold text-white outline-none transition hover:bg-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isPending ? "Wird gespeichert …" : "Speichern und importieren"}
        </button>
      </div>
      <p className="text-xs text-brand-muted">
        Die Adresse wird in PowerPeople gespeichert, zvoove wird dabei nicht direkt geändert. Ist sie bereits einer
        anderen Bewerbung zugeordnet, wird sie abgelehnt.
      </p>
    </form>
  );
}
