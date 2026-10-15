import { clsx } from "clsx";
import { Check } from "lucide-react";
import { PORTAL_STAGE_LABELS, type PortalState } from "@/lib/belehrungen/portal-types";

type StepKey = "sicherheit" | "folgebelehrung" | "pruefen" | "abschluss";

const STEP_LABELS: Record<StepKey, string> = {
  sicherheit: PORTAL_STAGE_LABELS.sicherheit,
  folgebelehrung: PORTAL_STAGE_LABELS.folgebelehrung,
  pruefen: "Prüfen",
  abschluss: "Abschluss",
};

const ORDER: StepKey[] = ["sicherheit", "folgebelehrung", "pruefen", "abschluss"];

/** Four-step progress overview. Text states ("erledigt", "aktuell") accompany the visual markers. */
export function PortalStepper({ state, current }: { state: PortalState; current: StepKey }) {
  const submitted = state.cycleStatus === "submitted";
  const done = (key: StepKey): boolean => {
    if (key === "sicherheit" || key === "folgebelehrung") {
      return state.stages.find((s) => s.stage === key)?.passed === true;
    }
    return submitted;
  };

  return (
    <nav aria-label="Fortschritt">
      <ol className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {ORDER.map((key, index) => (
          <li
            key={key}
            aria-current={key === current ? "step" : undefined}
            className={clsx(
              "flex items-center gap-2 rounded-lg border px-3 py-2 text-sm",
              key === current ? "border-brand-pink bg-white font-semibold" : "border-brand-border bg-white/70",
            )}
          >
            <span
              aria-hidden="true"
              className={clsx(
                "flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold",
                done(key) ? "bg-green-700 text-white" : "bg-brand-border text-brand-charcoal",
              )}
            >
              {done(key) ? <Check className="h-3.5 w-3.5" /> : index + 1}
            </span>
            <span>
              {STEP_LABELS[key]}
              <span className="sr-only">{done(key) ? " – erledigt" : key === current ? " – aktueller Schritt" : ""}</span>
            </span>
          </li>
        ))}
      </ol>
    </nav>
  );
}
