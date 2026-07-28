import {
  TOTAL_ONBOARDING_STEPS,
  getProgressPercentage,
  type OnboardingStep,
} from "@/lib/onboarding/steps";

type OnboardingProgressProps = {
  currentStep: OnboardingStep;
};

// Compact progress summary shown at every screen size — "Schritt X von 7",
// the current step's title, and a progress bar. On desktop this sits
// alongside the full OnboardingStepList; on mobile it's the only
// navigational context shown (see OnboardingStepList for why).
export function OnboardingProgress({ currentStep }: OnboardingProgressProps) {
  const percentage = getProgressPercentage(currentStep.number);

  return (
    <div className="w-full">
      <p className="text-sm font-medium text-brand-charcoal">
        Schritt {currentStep.number} von {TOTAL_ONBOARDING_STEPS}
      </p>
      <p className="mt-0.5 text-sm text-brand-muted">{currentStep.title}</p>
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percentage}
        aria-valuetext={`Schritt ${currentStep.number} von ${TOTAL_ONBOARDING_STEPS}`}
        className="mt-3 h-2 w-full overflow-hidden rounded-full bg-brand-border"
      >
        <div
          className="h-full rounded-full bg-brand-pink transition-all"
          style={{ width: `${percentage}%` }}
        />
      </div>
    </div>
  );
}
