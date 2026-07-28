import type { Metadata } from "next";
import { Card } from "@/components/ui/card";

export const metadata: Metadata = {
  title: "Onboarding | PowerPeople",
};

// Temporary placeholder redirect target for Ticket 4.1. The full
// onboarding wizard (loading the session by resumeTokenId, rendering
// the questionnaire) is not implemented yet.
export default async function OnboardingSessionPage({
  params,
}: {
  params: Promise<{ resumeTokenId: string }>;
}) {
  const { resumeTokenId } = await params;

  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-6 bg-brand-bg-secondary px-4 py-10 sm:px-6 sm:py-16 lg:px-8">
      <Card className="w-full max-w-md text-center">
        <h1 className="text-xl font-bold text-brand-charcoal sm:text-2xl">
          Sitzung erstellt
        </h1>
        <p className="mt-2 text-sm text-brand-muted">
          Ihre Onboarding-Sitzung wurde erfolgreich angelegt. Der weitere
          Ablauf folgt in Kürze.
        </p>
        <p className="mt-4 break-all text-xs text-brand-muted">
          Sitzungs-ID: {resumeTokenId}
        </p>
      </Card>
    </main>
  );
}
