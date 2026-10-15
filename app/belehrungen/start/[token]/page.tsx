import type { Metadata } from "next";
import { validateBelehrungInvitationToken } from "@/lib/office/belehrung-invitation-service";

// PLACEHOLDER (B2). The employee-facing Belehrungen flow is B3 and does
// not exist yet. This route only proves that invitation tokens validate
// server-side. It shows no employee data and starts nothing. Production
// invitations cannot reach it: live sending is locked (see
// lib/belehrungen/config.ts), and preview links are not tokens.
export const metadata: Metadata = {
  title: "Belehrungen | PowerPeople",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export const dynamic = "force-dynamic";

const MESSAGES = {
  valid: "Der Bereich für Ihre Belehrungen ist noch nicht verfügbar. Bitte versuchen Sie es später erneut.",
  expired: "Dieser Link ist abgelaufen. Bitte wenden Sie sich an PowerPeople.",
  invalid: "Dieser Link ist ungültig oder wurde ersetzt. Bitte wenden Sie sich an PowerPeople.",
} as const;

export default async function BelehrungenStartPlaceholderPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const state = await validateBelehrungInvitationToken(token);

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-3 p-6 text-center">
      <h1 className="text-xl font-semibold text-brand-charcoal">Belehrungen</h1>
      <p className="text-sm text-brand-muted">{MESSAGES[state]}</p>
    </main>
  );
}
