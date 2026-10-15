import Link from "next/link";
import { redirect } from "next/navigation";
import { CheckCircle2, Circle } from "lucide-react";
import { Card } from "@/components/ui/card";
import { PortalStepper } from "@/components/belehrungen/portal-stepper";
import { ReviewForm } from "@/components/belehrungen/review-form";
import { requirePortalState } from "@/lib/belehrungen/portal-page";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import { PORTAL_PATHS, PORTAL_STAGE_LABELS, PORTAL_STAGE_PATHS } from "@/lib/belehrungen/portal-types";

export const dynamic = "force-dynamic";

export default async function BelehrungenReviewPage() {
  const { state } = await requirePortalState();
  if (state.cycleStatus === "submitted") redirect(PORTAL_PATHS.done);

  return (
    <>
      <PortalStepper state={state} current="pruefen" />
      <Card className="flex flex-col gap-4">
        <h1 className="text-2xl font-bold text-brand-charcoal sm:text-3xl">Prüfen und absenden</h1>
        <ul className="flex flex-col gap-3">
          {state.stages.map((stage) => (
            <li key={stage.stage} className="flex items-start gap-3 rounded-lg border border-brand-border p-3">
              {stage.passed ? (
                <CheckCircle2 aria-hidden="true" className="mt-0.5 h-5 w-5 text-green-700" />
              ) : (
                <Circle aria-hidden="true" className="mt-0.5 h-5 w-5 text-brand-muted" />
              )}
              <span className="flex flex-col">
                <span className="font-semibold text-brand-charcoal">{PORTAL_STAGE_LABELS[stage.stage]}</span>
                <span className="text-sm text-brand-muted">
                  {stage.passed ? (
                    `Bestanden${stage.passedAt ? ` am ${formatGermanDateTime(stage.passedAt)}` : ""}`
                  ) : (
                    <>
                      Noch nicht bestanden.{" "}
                      <Link href={PORTAL_STAGE_PATHS[stage.stage]} prefetch={false} className="font-semibold text-brand-pink underline">
                        Jetzt bearbeiten
                      </Link>
                    </>
                  )}
                </span>
              </span>
            </li>
          ))}
        </ul>
        <ReviewForm canSubmit={state.canSubmit} />
      </Card>
    </>
  );
}
