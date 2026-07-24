import type { Metadata } from "next";
import Link from "next/link";
import Image from "next/image";
import { ShieldCheck, Save, RefreshCw } from "lucide-react";
import { Card } from "@/components/ui/card";
import powerPeopleLogo from "@/public/powerpeople-logo.png";

export const metadata: Metadata = {
  title: "PowerPeople – Mitarbeiter-Onboarding",
  description:
    "Sicheres Mitarbeiter-Onboarding, das Sie jederzeit fortsetzen können.",
};

const features = [
  {
    icon: ShieldCheck,
    title: "Sichere Datenverarbeitung",
    description:
      "Ihre Angaben werden während des gesamten Onboardings sicher verarbeitet und geschützt.",
  },
  {
    icon: Save,
    title: "Automatische Speicherung",
    description:
      "Ihre Eingaben werden automatisch gespeichert, damit kein Fortschritt verloren geht.",
  },
  {
    icon: RefreshCw,
    title: "Jederzeit fortsetzen",
    description:
      "Sie können das Onboarding pausieren und später an derselben Stelle fortsetzen.",
  },
];

export default function HomePage() {
  return (
    <>
      <main className="flex flex-1 flex-col items-center bg-brand-bg-secondary px-4 sm:px-6 lg:px-8">
        <section className="flex w-full max-w-3xl flex-col items-center py-14 text-center sm:py-20 lg:py-28">
          <Image
            src={powerPeopleLogo}
            alt="PowerPeople"
            priority
            className="h-auto w-60 sm:w-72 lg:w-[360px]"
          />
          <p className="mt-4 text-lg font-medium text-brand-charcoal sm:text-xl">
            Mitarbeiter-Onboarding
          </p>
          <p className="mt-6 max-w-xl text-base text-brand-muted">
            Das Onboarding ist sicher und kann jederzeit fortgesetzt werden,
            damit Sie es in Ihrem eigenen Tempo abschließen können, ohne Ihren
            Fortschritt zu verlieren.
          </p>
          <Link
            href="/start"
            className="mt-10 inline-flex w-full items-center justify-center rounded-lg bg-brand-pink px-6 py-3 font-semibold text-white outline-none transition hover:bg-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2 sm:w-auto"
          >
            Onboarding starten
          </Link>
        </section>

        <section className="grid w-full max-w-5xl grid-cols-1 gap-6 pb-16 sm:pb-24 md:grid-cols-3">
          {features.map(({ icon: Icon, title, description }) => (
            <Card key={title} className="flex flex-col items-start gap-3">
              <span className="rounded-lg bg-brand-pink/10 p-2.5 text-brand-pink">
                <Icon className="size-6" aria-hidden="true" />
              </span>
              <h2 className="text-lg font-semibold text-brand-charcoal">{title}</h2>
              <p className="text-sm text-brand-muted">{description}</p>
            </Card>
          ))}
        </section>
      </main>

      <footer className="border-t border-brand-border bg-white px-4 py-6 text-center text-sm text-brand-muted">
        © {new Date().getFullYear()} PowerPeople. Alle Rechte vorbehalten.
      </footer>
    </>
  );
}
