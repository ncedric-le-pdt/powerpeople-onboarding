import { Button } from "@/components/ui/button";

export function WelcomeStep() {
  return (
    <div className="text-center">
      <h1 className="text-xl font-bold text-brand-charcoal sm:text-2xl">
        Willkommen bei PowerPeople
      </h1>
      <p className="mt-4 text-sm text-brand-muted">
        In den nächsten Schritten erfassen wir die Informationen und
        Dokumente, die wir für Ihre Einstellung benötigen.
      </p>
      <p className="mt-4 text-sm text-brand-muted">
        Sie können Ihre Angaben schrittweise vervollständigen. Bitte halten
        Sie Ihre persönlichen Daten, Bankverbindung und erforderlichen
        Dokumente bereit.
      </p>
      {/* Disabled until Ticket 5.2 adds the /personal-data route — an
          enabled link here would navigate to a route that intentionally
          404s today. */}
      <Button type="button" disabled className="mt-6 w-full sm:w-auto">
        Onboarding beginnen
      </Button>
    </div>
  );
}
