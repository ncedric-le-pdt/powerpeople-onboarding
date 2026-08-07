"use client";

import { useEffect } from "react";
import Link from "next/link";
import { Card } from "@/components/ui/card";

// Catches infrastructure failures thrown from
// app/office/(dashboard)/layout.tsx's verifyOfficeSession() call (Auth
// service errors, office_users query failures — see lib/office/session.ts)
// as well as anything else thrown under /office. Placement matters: an
// error.js never wraps the layout.js it's a sibling of, only nested
// layouts below it, so this file lives at app/office/ (see layout.tsx's
// comment), one level above the dashboard layout that actually throws.
export default function OfficeError({
  error,
  unstable_retry,
}: {
  error: Error & { digest?: string };
  unstable_retry: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-6 bg-brand-bg-secondary px-4 py-10 sm:px-6 lg:px-8">
      <Card className="w-full max-w-md text-center">
        <h1 className="text-xl font-bold text-brand-charcoal sm:text-2xl">
          Etwas ist schiefgelaufen
        </h1>
        <p className="mt-2 text-sm text-brand-muted">
          Der Office-Bereich ist derzeit nicht verfügbar. Bitte versuchen Sie
          es erneut.
        </p>
        <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:justify-center">
          <button
            type="button"
            onClick={unstable_retry}
            className="inline-flex items-center justify-center rounded-lg bg-brand-pink px-6 py-3 font-semibold text-white outline-none transition hover:bg-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
          >
            Erneut versuchen
          </button>
          <Link
            href="/office/login"
            className="inline-flex items-center justify-center rounded-lg bg-white px-6 py-3 font-semibold text-brand-pink outline-none ring-1 ring-inset ring-brand-pink/30 transition hover:bg-brand-pink/5 focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
          >
            Zur Anmeldung
          </Link>
        </div>
      </Card>
    </main>
  );
}
