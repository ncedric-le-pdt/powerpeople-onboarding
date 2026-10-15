import { redirect } from "next/navigation";
import { CheckCircle2 } from "lucide-react";
import { Card } from "@/components/ui/card";
import { PortalStepper } from "@/components/belehrungen/portal-stepper";
import { requirePortalState } from "@/lib/belehrungen/portal-page";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import { PORTAL_PATHS } from "@/lib/belehrungen/portal-types";

export const dynamic = "force-dynamic";

/** Confirmation. Shows nothing but the submission time; reachable until the session or link expires. */
export default async function BelehrungenDonePage() {
  const { state } = await requirePortalState();
  if (state.cycleStatus !== "submitted") redirect(PORTAL_PATHS.landing);

  return (
    <>
      <PortalStepper state={state} current="abschluss" />
      <Card className="flex flex-col items-center gap-3 text-center">
        <CheckCircle2 aria-hidden="true" className="h-12 w-12 text-green-700" />
        <h1 className="text-2xl font-bold text-brand-charcoal sm:text-3xl">Vielen Dank!</h1>
        <p className="text-brand-charcoal">
          Deine Belehrungen wurden verbindlich abgegeben
          {state.submittedAt ? ` (${formatGermanDateTime(state.submittedAt)})` : ""}. Du musst nichts weiter tun und
          kannst dieses Fenster schließen.
        </p>
      </Card>
    </>
  );
}
