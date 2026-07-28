import type { Metadata } from "next";
import { cookies } from "next/headers";
import Link from "next/link";
import { z } from "zod";
import { Card } from "@/components/ui/card";
import { verifyApplicantSession } from "@/lib/applicants/session-verification";

export const metadata: Metadata = {
  title: "Onboarding | PowerPeople",
};

const RESUME_TOKEN_COOKIE_NAME = "pp_onboarding_v1";

const resumeTokenIdSchema = z.uuid();

// Same generic response for every denial reason (missing cookie, invalid
// UUID, no matching row, hash mismatch) — never reveal which one failed.
function DeniedAccess() {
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

// Temporary placeholder for a verified session. The full onboarding wizard
// (loading and rendering the questionnaire) is not implemented yet.
function OnboardingPlaceholder() {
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
      </Card>
    </main>
  );
}

export default async function OnboardingSessionPage({
  params,
}: {
  params: Promise<{ resumeTokenId: string }>;
}) {
  const { resumeTokenId } = await params;

  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) {
    return <DeniedAccess />;
  }

  const cookieStore = await cookies();
  const rawToken = cookieStore.get(RESUME_TOKEN_COOKIE_NAME)?.value;

  if (!rawToken) {
    return <DeniedAccess />;
  }

  const result = await verifyApplicantSession(
    parsedResumeTokenId.data,
    rawToken,
  );

  if (!result.valid) {
    return <DeniedAccess />;
  }

  return <OnboardingPlaceholder />;
}
