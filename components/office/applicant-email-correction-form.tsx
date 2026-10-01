"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import {
  correctApplicantEmailAction,
  type CorrectApplicantEmailActionResult,
} from "@/app/office/(dashboard)/invitations/actions";

type ApplicantEmailCorrectionFormProps = {
  inboundCandidateId: string;
  currentEmail: string;
  /** The invitation was already sent to the current address. */
  invitationAlreadySent: boolean;
  onResult: (result: CorrectApplicantEmailActionResult) => void;
  onCancel: () => void;
};

/**
 * Explicit "E-Mail korrigieren" for an imported applicant: shows the
 * current address, takes the new one, and only changes anything on
 * "Korrektur speichern". Nothing is sent by saving.
 */
export function ApplicantEmailCorrectionForm({
  inboundCandidateId,
  currentEmail,
  invitationAlreadySent,
  onResult,
  onCancel,
}: ApplicantEmailCorrectionFormProps) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [isPending, startTransition] = useTransition();
  const inputId = `applicant-email-${inboundCandidateId}`;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isPending) return;
    startTransition(async () => {
      onResult(await correctApplicantEmailAction(inboundCandidateId, email));
      router.refresh();
    });
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-2" noValidate>
      <p className="text-sm text-brand-charcoal">
        Aktuelle E-Mail-Adresse: <span className="break-all font-medium">{currentEmail}</span>
      </p>
      <label htmlFor={inputId} className="text-sm font-medium text-brand-charcoal">
        Neue E-Mail-Adresse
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
          {isPending ? "Wird gespeichert …" : "Korrektur speichern"}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={isPending}
          className="inline-flex items-center justify-center rounded-lg bg-white px-4 py-2 text-sm font-medium text-brand-charcoal ring-1 ring-inset ring-brand-border outline-none transition hover:bg-brand-bg-secondary focus-visible:ring-2 focus-visible:ring-brand-pink disabled:opacity-60"
        >
          Abbrechen
        </button>
      </div>
      {invitationAlreadySent ? (
        <p className="text-xs text-orange-700">
          Die Einladung wurde bereits an die aktuelle Adresse versendet. Mit der Korrektur wird der bisherige Link ungültig.
          Es wird nicht automatisch eine neue Einladung versendet.
        </p>
      ) : (
        <p className="text-xs text-brand-muted">
          Beim Speichern wird keine Einladung versendet. Ist die Adresse bereits einer anderen Bewerbung zugeordnet, wird sie
          abgelehnt.
        </p>
      )}
    </form>
  );
}
