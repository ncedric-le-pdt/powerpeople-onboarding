import type { Metadata } from "next";
import { cookies } from "next/headers";
import Link from "next/link";
import { z } from "zod";
import { Card } from "@/components/ui/card";
import { verifyApplicantSession } from "@/lib/applicants/session-verification";
import { OnboardingShell } from "@/components/onboarding/onboarding-shell";
import { WelcomeStep } from "@/components/onboarding/welcome-step";
import { ONBOARDING_STEPS, getStepByNumber } from "@/lib/onboarding/steps";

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

  // Only "welcome" has a real step component today (Ticket 5.1). Steps
  // 2+ get their own routes under /onboarding/[resumeTokenId]/{stepId}
  // as they're built — this page keeps rendering step 1 regardless of
  // result.currentStep until there's more than one step to choose from.
  const activeStep = getStepByNumber(result.currentStep) ?? ONBOARDING_STEPS[0];

  return (
    <OnboardingShell currentStep={activeStep}>
      <WelcomeStep />
    </OnboardingShell>
  );
}
