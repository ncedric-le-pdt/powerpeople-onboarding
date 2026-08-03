import type { ReactNode } from "react";
import { Card } from "@/components/ui/card";
import { OnboardingHeader } from "@/components/onboarding/onboarding-header";
import { OnboardingProgress } from "@/components/onboarding/onboarding-progress";
import { OnboardingStepList } from "@/components/onboarding/onboarding-step-list";
import type { OnboardingStep } from "@/lib/onboarding/steps";

type OnboardingShellProps = {
  currentStep: OnboardingStep;
  furthestReachedStepNumber: number;
  children: ReactNode;
};

// Overall wizard page structure: branding, progress, step navigation, and
// the active step's content area. Desktop shows a two-column layout (step
// list sidebar + content); the step list collapses away on mobile, where
// OnboardingProgress's compact summary is the only navigation shown.
//
// `currentStep` is the step being actively displayed (derived from which
// route rendered this shell). `furthestReachedStepNumber` is the
// database's applicants.current_step — the furthest step a save has
// advanced past — used only to compute completed/upcoming states in the
// sidebar list. These intentionally are not the same number.
export function OnboardingShell({
  currentStep,
  furthestReachedStepNumber,
  children,
}: OnboardingShellProps) {
  return (
    <main className="flex flex-1 flex-col items-center gap-8 bg-brand-bg-secondary px-4 pt-6 pb-12 sm:gap-10 sm:px-6 sm:pt-8 sm:pb-16 lg:gap-12 lg:px-8 lg:pt-10 lg:pb-20">
      <OnboardingHeader />

      <div className="w-full max-w-7xl">
        <OnboardingProgress currentStep={currentStep} />

        <div className="mt-8 grid grid-cols-1 gap-10 sm:mt-10 md:grid-cols-[300px_minmax(0,1fr)] lg:mt-12 lg:gap-12">
          <OnboardingStepList
            activeStepNumber={currentStep.number}
            furthestReachedStepNumber={furthestReachedStepNumber}
          />
          <Card className="flex flex-col justify-center p-8 sm:min-h-[420px] sm:p-10 lg:min-h-[480px]">
            {children}
          </Card>
        </div>
      </div>
    </main>
  );
}
