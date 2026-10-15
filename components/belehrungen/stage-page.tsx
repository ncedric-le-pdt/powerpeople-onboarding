import { redirect } from "next/navigation";
import { Card } from "@/components/ui/card";
import { PortalStepper } from "@/components/belehrungen/portal-stepper";
import { TrainingStage } from "@/components/belehrungen/training-stage";
import { requirePortalState } from "@/lib/belehrungen/portal-page";
import { openPortalStage } from "@/lib/belehrungen/portal-service";
import { PORTAL_PATHS, PORTAL_STAGE_LABELS, PORTAL_STAGE_PATHS, type PortalStage } from "@/lib/belehrungen/portal-types";

/**
 * Server half of a stage page. The order is enforced by the database; the
 * redirect for a locked stage is only the friendly side of that.
 */
export async function StagePage({ stage }: { stage: PortalStage }) {
  const { sessionHash, state } = await requirePortalState();
  if (state.cycleStatus === "submitted") redirect(PORTAL_PATHS.done);

  const opened = await openPortalStage(sessionHash, stage);
  if (!opened.ok) {
    if (opened.reason === "locked") redirect(PORTAL_STAGE_PATHS.sicherheit);
    if (opened.reason === "submitted") redirect(PORTAL_PATHS.done);
    if (opened.reason === "session") redirect(PORTAL_PATHS.invalid);

    return (
      <>
        <PortalStepper state={state} current={stage} />
        <Card className="text-center">
          <h1 className="text-xl font-bold text-brand-charcoal">{PORTAL_STAGE_LABELS[stage]}</h1>
          <p className="mt-3 text-sm text-brand-muted">
            Diese Belehrung ist gerade noch nicht verfügbar. Bitte versuche es später erneut oder wende dich an
            PowerPeople.
          </p>
        </Card>
      </>
    );
  }

  const next =
    stage === "sicherheit"
      ? { href: PORTAL_STAGE_PATHS.folgebelehrung, label: "Weiter zur Folgebelehrung" }
      : { href: PORTAL_PATHS.review, label: "Weiter zur Prüfung" };

  return (
    <>
      <PortalStepper state={state} current={stage} />
      <h1 className="text-2xl font-bold text-brand-charcoal sm:text-3xl">{PORTAL_STAGE_LABELS[stage]}</h1>
      <TrainingStage content={opened.content} nextHref={next.href} nextLabel={next.label} />
    </>
  );
}
