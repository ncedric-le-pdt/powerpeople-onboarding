import type { Metadata } from "next";
import { getVerifiedApplicantSession } from "@/lib/applicants/session-verification";
import { OnboardingShell } from "@/components/onboarding/onboarding-shell";
import { WelcomeStep } from "@/components/onboarding/welcome-step";
import { getStepById } from "@/lib/onboarding/steps";

export const metadata: Metadata = {
  title: "Onboarding | PowerPeople",
};

export default async function OnboardingSessionPage({
  params,
}: {
  params: Promise<{ resumeTokenId: string }>;
}) {
  const { resumeTokenId } = await params;

  // layout.tsx is the single place that decides access; this call is
  // deduped by React's cache() (see session-verification.ts) and exists
  // only so TypeScript can narrow `result` to the valid-session shape.
  // If verification fails, layout.tsx has already rendered DeniedAccess
  // instead of this page, so this branch is unreachable in practice.
  const result = await getVerifiedApplicantSession(resumeTokenId);
  if (!result.valid) {
    return null;
  }

  const activeStep = getStepById("welcome");
  if (!activeStep) {
    throw new Error("Missing 'welcome' step configuration");
  }

  return (
    <OnboardingShell
      currentStep={activeStep}
      furthestReachedStepNumber={result.currentStep}
    >
      <WelcomeStep resumeTokenId={resumeTokenId} firstName={result.firstName} />
    </OnboardingShell>
  );
}
