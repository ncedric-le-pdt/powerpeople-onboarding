import type { ReactNode } from "react";
import { Card } from "@/components/ui/card";
import { OnboardingHeader } from "@/components/onboarding/onboarding-header";
import { OnboardingProgress } from "@/components/onboarding/onboarding-progress";
import { OnboardingStepList } from "@/components/onboarding/onboarding-step-list";
import type { OnboardingStep } from "@/lib/onboarding/steps";

type OnboardingShellProps = {
  currentStep: OnboardingStep;
  children: ReactNode;
};

// Overall wizard page structure: branding, progress, step navigation, and
// the active step's content area. Desktop shows a two-column layout (step
// list sidebar + content); the step list collapses away on mobile, where
// OnboardingProgress's compact summary is the only navigation shown.
export function OnboardingShell({ currentStep, children }: OnboardingShellProps) {
  return (
    <main className="flex flex-1 flex-col items-center gap-6 bg-brand-bg-secondary px-4 py-10 sm:gap-8 sm:px-6 sm:py-16 lg:px-8">
      <OnboardingHeader />

      <div className="w-full max-w-3xl">
        <OnboardingProgress currentStep={currentStep} />

        <div className="mt-6 grid grid-cols-1 gap-8 md:grid-cols-[200px_1fr] sm:mt-8">
          <OnboardingStepList currentStepNumber={currentStep.number} />
          <Card>{children}</Card>
        </div>
      </div>
    </main>
  );
}
