import { Button } from "@/components/ui/button";

export function WelcomeStep() {
  return (
    <div className="text-center">
      <h1 className="text-2xl font-bold text-brand-charcoal sm:text-3xl">
        Willkommen bei PowerPeople
      </h1>
      <p className="mt-5 text-base text-brand-muted sm:mt-6">
        In den nächsten Schritten erfassen wir die Informationen und
        Dokumente, die wir für Ihre Einstellung benötigen.
      </p>
      <p className="mt-5 text-base text-brand-muted sm:mt-6">
        Sie können Ihre Angaben schrittweise vervollständigen. Bitte halten
        Sie Ihre persönlichen Daten, Bankverbindung und erforderlichen
        Dokumente bereit.
      </p>
      {/* Disabled until Ticket 5.2 adds the /personal-data route — an
          enabled link here would navigate to a route that intentionally
          404s today. */}
      <Button type="button" disabled className="mt-8 w-full sm:w-auto">
        Onboarding beginnen
      </Button>
    </div>
  );
}
