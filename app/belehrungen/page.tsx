import Link from "next/link";
import { redirect } from "next/navigation";
import { CheckCircle2, Circle, Lock } from "lucide-react";
import { Card } from "@/components/ui/card";
import { PortalStepper } from "@/components/belehrungen/portal-stepper";
import { requirePortalState } from "@/lib/belehrungen/portal-page";
import {
  PORTAL_PATHS,
  PORTAL_STAGE_LABELS,
  nextPortalPath,
} from "@/lib/belehrungen/portal-types";

export const dynamic = "force-dynamic";

export default async function BelehrungenLandingPage() {
  const { state } = await requirePortalState();
  if (state.cycleStatus === "submitted") redirect(PORTAL_PATHS.done);

  const started = state.stages.some((s) => s.videoStarted || s.passed);
  const href = nextPortalPath(state);

  return (
    <>
      <PortalStepper state={state} current={state.stages.find((s) => !s.passed)?.stage ?? "pruefen"} />

      <Card className="flex flex-col gap-4">
        <h1 className="text-2xl font-bold text-brand-charcoal sm:text-3xl">
          {state.firstName ? `Willkommen, ${state.firstName}!` : "Willkommen!"}
        </h1>
        <p className="text-brand-charcoal">
          Hier erledigst du deine Belehrungen bei PowerPeople. Plane etwa eine halbe Stunde ein. Du musst nichts
          installieren. Dein Fortschritt wird gespeichert – du kannst jederzeit unterbrechen und später mit demselben
          Link weitermachen.
        </p>
        <ol className="flex flex-col gap-3">
          {state.stages.map((stage, index) => (
            <li key={stage.stage} className="flex items-start gap-3 rounded-lg border border-brand-border p-3">
              <span aria-hidden="true" className="mt-0.5">
                {stage.passed ? (
                  <CheckCircle2 className="h-5 w-5 text-green-700" />
                ) : stage.unlocked ? (
                  <Circle className="h-5 w-5 text-brand-muted" />
                ) : (
                  <Lock className="h-5 w-5 text-brand-muted" />
                )}
              </span>
              <span className="flex flex-col">
                <span className="font-semibold text-brand-charcoal">
                  {index + 1}. {PORTAL_STAGE_LABELS[stage.stage]}
                </span>
                <span className="text-sm text-brand-muted">
                  {stage.passed
                    ? "Bestanden"
                    : !stage.unlocked
                      ? "Wird freigeschaltet, sobald die Sicherheitsbelehrung bestanden ist."
                      : "Video ansehen, danach drei Fragen beantworten."}
                </span>
              </span>
            </li>
          ))}
        </ol>
        <p className="text-sm text-brand-muted">
          Zum Schluss prüfst du deine Angaben und schickst alles verbindlich ab.
        </p>
        <Link
          href={href}
          prefetch={false}
          className="inline-flex w-full items-center justify-center rounded-lg bg-brand-pink px-6 py-3 font-semibold text-white outline-none transition hover:bg-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2 sm:w-auto sm:self-start"
        >
          {started ? "Fortsetzen" : "Starten"}
        </Link>
      </Card>
    </>
  );
}
