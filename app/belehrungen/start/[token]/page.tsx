import type { Metadata } from "next";
import { PortalStartButton } from "@/components/belehrungen/portal-start-button";
import { startPortalAction } from "./actions";

export const metadata: Metadata = {
  title: "Belehrungen öffnen | PowerPeople",
};

export const dynamic = "force-dynamic";

/**
 * Landing page of the invitation link. It renders identically for every
 * token (valid, expired, revoked, malformed) and performs no lookup, so a
 * mail scanner or link preview can visit it any number of times without
 * effect. The token is only bound into the button's Server Action.
 */
export default async function BelehrungenStartPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;

  return (
    <section className="flex flex-col items-center gap-6 text-center">
      <h1 className="text-2xl font-bold text-brand-charcoal sm:text-3xl">Deine Belehrungen</h1>
      <p className="max-w-md text-sm text-brand-muted sm:text-base">
        Klicke auf „Belehrungen öffnen“, um deine Sicherheitsbelehrung und die Folgebelehrung zum Infektionsschutz
        zu starten oder fortzusetzen.
      </p>
      <PortalStartButton action={startPortalAction.bind(null, token)} />
    </section>
  );
}
