import Link from "next/link";

type WelcomeStepProps = {
  resumeTokenId: string;
};

export function WelcomeStep({ resumeTokenId }: WelcomeStepProps) {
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
      <Link
        href={`/onboarding/${resumeTokenId}/personal-data`}
        className="mt-8 inline-flex w-full items-center justify-center rounded-lg bg-brand-pink px-6 py-3 font-semibold text-white outline-none transition hover:bg-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2 sm:w-auto"
      >
        Onboarding beginnen
      </Link>
    </div>
  );
}
