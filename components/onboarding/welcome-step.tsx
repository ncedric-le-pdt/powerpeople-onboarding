import Link from "next/link";

type WelcomeStepProps = {
  resumeTokenId: string;
  firstName: string | null;
};

// Applicant-facing labels only — deliberately not sourced from
// lib/onboarding/steps.ts's ONBOARDING_STEPS. That list is the wizard's
// own step-by-step navigation model (includes "welcome" itself and uses
// exact route/title text); this is a short, standalone overview meant
// to read as a friendly summary, not another progress indicator (per
// this ticket's own product decision), so it intentionally keeps its
// own short wording rather than reusing/aliasing those titles.
const OVERVIEW_ITEMS = [
  "Persönliche Angaben",
  "Adresse & Kontakt",
  "Beschäftigung",
  "Bank & Steuer",
  "Weitere Angaben",
  "Dokumente",
  "Prüfung",
];

export function WelcomeStep({ resumeTokenId, firstName }: WelcomeStepProps) {
  const trimmedFirstName = firstName?.trim();
  const heading = trimmedFirstName
    ? `Willkommen bei PowerPeople, ${trimmedFirstName}!`
    : "Willkommen bei PowerPeople!";

  return (
    <div className="text-center">
      <h1 className="text-2xl font-bold text-brand-charcoal sm:text-3xl">{heading}</h1>
      <p className="mt-5 text-base text-brand-muted sm:mt-6">
        Für Ihre Einstellung benötigen wir noch einige Angaben und
        Dokumente von Ihnen. Sie können diese Schritt für Schritt
        vervollständigen.
      </p>

      <ul className="mx-auto mt-6 max-w-xs list-none space-y-2 text-left text-sm text-brand-muted sm:mt-8">
        {OVERVIEW_ITEMS.map((item) => (
          <li key={item} className="flex items-center gap-2">
            <span aria-hidden="true" className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-brand-pink" />
            {item}
          </li>
        ))}
      </ul>

      <Link
        href={`/onboarding/${resumeTokenId}/personal-data`}
        className="mt-8 inline-flex w-full items-center justify-center rounded-lg bg-brand-pink px-6 py-3 font-semibold text-white outline-none transition hover:bg-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2 sm:w-auto"
      >
        Onboarding starten
      </Link>
    </div>
  );
}
