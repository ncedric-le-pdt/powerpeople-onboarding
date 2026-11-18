"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/office/confirm-dialog";
import { setOperationalOutcomeAction } from "@/app/office/(dashboard)/applicants/actions";

type Outcome = "nicht_angetreten" | "manuell_erledigt";

const COPY: Record<Outcome, { label: string; title: string; description: string; pending: string }> = {
  nicht_angetreten: {
    label: "Nicht angetreten",
    title: "Als „Nicht angetreten“ markieren?",
    description:
      "Die Person hat das Onboarding abgeschlossen, die Tätigkeit aber nicht angetreten. Sie verschwindet aus den aktiven Listen. Alle Daten, Dokumente und der Exportverlauf bleiben erhalten; zvoove wird nicht verändert.",
    pending: "Wird gespeichert…",
  },
  manuell_erledigt: {
    label: "Manuell erledigt",
    title: "Als „Manuell erledigt“ markieren?",
    description:
      "Das Onboarding wurde außerhalb von PowerPeople erledigt. Die Person verschwindet aus den aktiven Listen und erhält keine Erinnerungen mehr. Es wird kein Export erstellt; alle Daten und der Verlauf bleiben erhalten.",
    pending: "Wird gespeichert…",
  },
};

type OperationalOutcomeControlsProps = {
  applicantId: string;
  applicantName: string;
  canMarkNichtAngetreten: boolean;
  canMarkManuellErledigt: boolean;
  /** "row" is the compact applicant-list action; "detail" is the full-size button group. */
  variant?: "row" | "detail";
};

/** Shows only the eligible actions (eligibility is decided and enforced in PostgreSQL). */
export function OperationalOutcomeControls({
  applicantId,
  applicantName,
  canMarkNichtAngetreten,
  canMarkManuellErledigt,
  variant = "row",
}: OperationalOutcomeControlsProps) {
  const router = useRouter();
  const [open, setOpen] = useState<Outcome | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const outcomes: Outcome[] = [
    ...(canMarkNichtAngetreten ? (["nicht_angetreten"] as const) : []),
    ...(canMarkManuellErledigt ? (["manuell_erledigt"] as const) : []),
  ];
  if (outcomes.length === 0 && !notice) return null;

  async function confirm() {
    if (pending || !open) return;
    setPending(true);
    setError(null);
    let result: Awaited<ReturnType<typeof setOperationalOutcomeAction>>;
    try {
      result = await setOperationalOutcomeAction(applicantId, open);
    } catch {
      result = { success: false, error: "Die Aktion konnte nicht ausgeführt werden. Bitte versuchen Sie es erneut." };
    }
    setPending(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    setOpen(null);
    setNotice(result.message);
    router.refresh();
  }

  const detail = variant === "detail";

  return (
    <div
      className={detail ? "flex flex-wrap items-center gap-3" : "mr-4 inline-flex items-center gap-3"}
      onClick={(event) => event.stopPropagation()}
    >
      {notice && (
        <p role="status" className="text-sm text-brand-muted">
          {notice}
        </p>
      )}
      {outcomes.map((outcome) =>
        detail ? (
          <Button
            key={outcome}
            type="button"
            variant="secondary"
            onClick={() => {
              setError(null);
              setOpen(outcome);
            }}
          >
            {COPY[outcome].label}
          </Button>
        ) : (
          <button
            key={outcome}
            type="button"
            aria-label={`${applicantName}: ${COPY[outcome].label}`}
            onClick={() => {
              setError(null);
              setOpen(outcome);
            }}
            className="text-xs font-medium text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
          >
            {COPY[outcome].label}
          </button>
        ),
      )}
      {open && (
        <ConfirmDialog
          open
          title={COPY[open].title}
          description={COPY[open].description}
          confirmLabel="Bestätigen"
          pendingLabel={COPY[open].pending}
          onCancel={() => !pending && setOpen(null)}
          onConfirm={confirm}
          isSubmitting={pending}
          error={error}
        />
      )}
    </div>
  );
}
