"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { TriangleAlert } from "lucide-react";
import { closeInformationRequestAction, resolveRequirementAction } from "@/app/lohn/(dashboard)/recent/actions";

type Resolution = "not_required" | "done_externally";

type LohnRequirementActionsProps = {
  applicantId: string;
  /** Exactly one of the two ids is set. */
  requirementId: string | null;
  requestId: string | null;
  /** Names the requirement for screen readers and the confirmation text. */
  requirementLabel: string;
};

const COPY: Record<Resolution, { button: string; title: string; hint: string; confirm: string }> = {
  not_required: {
    button: "Nicht erforderlich",
    title: "Als nicht erforderlich markieren?",
    hint: "Die Anforderung entfällt. Es wird nichts hochgeladen, nichts nach Zvoove übertragen und es gibt keine Erinnerungen mehr dafür.",
    confirm: "Als nicht erforderlich speichern",
  },
  done_externally: {
    button: "Erledigt",
    title: "Als außerhalb des Portals erledigt markieren?",
    hint: "Die Anforderung wurde auf anderem Weg erfüllt. Es wird kein Dokument angelegt und nichts nach Zvoove übertragen; es gibt keine Erinnerungen mehr dafür.",
    confirm: "Als erledigt speichern",
  },
};

const REASON_MIN = 5;
const REASON_MAX = 500;

/**
 * "Nicht erforderlich" / "Erledigt" beside one outstanding requirement. Two steps: choose, then confirm with a
 * mandatory reason (stored with the Lohn user and the time). Only this requirement is resolved; the server action
 * re-verifies the Lohn session and the database enforces branch and state.
 */
export function LohnRequirementActions({ applicantId, requirementId, requestId, requirementLabel }: LohnRequirementActionsProps) {
  const router = useRouter();
  const reasonId = useId();
  const [choice, setChoice] = useState<Resolution | null>(null);
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trimmed = reason.trim();
  const reasonValid = trimmed.length >= REASON_MIN && trimmed.length <= REASON_MAX;

  async function confirm() {
    if (pending || !choice || !reasonValid) return;
    setPending(true);
    setError(null);
    let result: Awaited<ReturnType<typeof resolveRequirementAction>>;
    try {
      result =
        requirementId !== null
          ? await resolveRequirementAction(applicantId, requirementId, choice, trimmed)
          : await closeInformationRequestAction(applicantId, requestId ?? "", choice, trimmed);
    } catch {
      result = { success: false, error: "Die Aktion konnte nicht ausgeführt werden. Bitte versuchen Sie es erneut." };
    }
    setPending(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    setChoice(null);
    setReason("");
    router.refresh();
  }

  if (!choice) {
    return (
      <span className="flex flex-wrap gap-2" data-testid="lohn-requirement-actions">
        {(Object.keys(COPY) as Resolution[]).map((key) => (
          <button
            key={key}
            type="button"
            onClick={() => setChoice(key)}
            aria-label={`${requirementLabel}: ${COPY[key].button}`}
            className="rounded-md border border-brand-border bg-brand-bg-secondary px-2.5 py-1 text-sm font-medium text-brand-charcoal outline-none transition hover:bg-brand-border focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
          >
            {COPY[key].button}
          </button>
        ))}
      </span>
    );
  }

  const copy = COPY[choice];
  return (
    <span
      role="group"
      aria-label={`${requirementLabel}: ${copy.button} bestätigen`}
      data-testid="lohn-requirement-confirmation"
      className="flex w-full max-w-md flex-col gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950"
    >
      <span className="flex items-start gap-2">
        <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-700" aria-hidden={true} />
        <span className="font-medium leading-snug">
          {copy.title}
          <span className="mt-0.5 block font-normal text-amber-900">{copy.hint}</span>
        </span>
      </span>
      <label htmlFor={reasonId} className="flex flex-col gap-1 font-medium">
        Grund (Pflichtangabe)
        <textarea
          id={reasonId}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          maxLength={REASON_MAX}
          rows={2}
          disabled={pending}
          className="w-full rounded-md border border-amber-300 bg-white px-2 py-1.5 font-normal text-brand-charcoal outline-none focus-visible:ring-2 focus-visible:ring-amber-900"
        />
        <span className="text-xs font-normal text-amber-900">{REASON_MIN} bis {REASON_MAX} Zeichen, wird im Verlauf gespeichert.</span>
      </label>
      <span className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={confirm}
          disabled={pending || !reasonValid}
          className="rounded-md bg-amber-900 px-3 py-1.5 font-medium text-white outline-none transition hover:bg-amber-950 focus-visible:ring-2 focus-visible:ring-amber-900 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {pending ? "Wird gespeichert…" : copy.confirm}
        </button>
        <button
          type="button"
          onClick={() => {
            setChoice(null);
            setError(null);
          }}
          disabled={pending}
          className="rounded-md border border-amber-400 bg-white px-3 py-1.5 font-medium text-amber-950 outline-none transition hover:bg-amber-100 focus-visible:ring-2 focus-visible:ring-amber-900 focus-visible:ring-offset-1 disabled:opacity-60"
        >
          Abbrechen
        </button>
      </span>
      {error ? (
        <span role="alert" className="text-red-700">
          {error}
        </span>
      ) : null}
    </span>
  );
}
