import Link from "next/link";
import { Card } from "@/components/ui/card";

// Same generic response for every denial reason (missing cookie, invalid
// UUID, no matching row, hash mismatch) — never reveal which one failed.
export function DeniedAccess() {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-6 bg-brand-bg-secondary px-4 py-10 sm:px-6 sm:py-16 lg:px-8">
      <Card className="w-full max-w-md text-center">
        <h1 className="text-xl font-bold text-brand-charcoal sm:text-2xl">
          Sitzung nicht verfügbar
        </h1>
        <p className="mt-2 text-sm text-brand-muted">
          Diese Onboarding-Sitzung ist ungültig, abgelaufen oder kann auf
          diesem Gerät nicht fortgesetzt werden.
        </p>
        <Link
          href="/start"
          className="mt-6 inline-flex w-full items-center justify-center rounded-lg bg-brand-pink px-6 py-3 font-semibold text-white outline-none transition hover:bg-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2 sm:w-auto"
        >
          Zurück zum Start
        </Link>
      </Card>
    </main>
  );
}
