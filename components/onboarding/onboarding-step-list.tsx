import { Check } from "lucide-react";
import { clsx } from "clsx";
import { ONBOARDING_STEPS, getStepDisplayState } from "@/lib/onboarding/steps";

type OnboardingStepListProps = {
  activeStepNumber: number;
  furthestReachedStepNumber: number;
};

// Full step-by-step overview. Desktop-only by design — a seven-item
// vertical list would be cramped and low-value on a phone screen, where
// OnboardingProgress's compact "Schritt X von 7" summary already covers
// the same information.
//
// Step state (completed/active/upcoming) is never signaled by color
// alone: completed steps additionally get a check icon, and the active
// step additionally gets aria-current="step" plus bold text — someone
// who can't perceive color still gets the same information.
export function OnboardingStepList({
  activeStepNumber,
  furthestReachedStepNumber,
}: OnboardingStepListProps) {
  return (
    <nav aria-label="Onboarding-Fortschritt" className="hidden md:block">
      <ol className="flex flex-col gap-5 lg:gap-6">
        {ONBOARDING_STEPS.map((step) => {
          const state = getStepDisplayState(
            step.number,
            activeStepNumber,
            furthestReachedStepNumber,
          );
          const isActive = state === "active";
          const isCompleted = state === "completed";

          return (
            <li key={step.id}>
              <div
                aria-current={isActive ? "step" : undefined}
                className="flex items-center gap-3"
              >
                <span
                  className={clsx(
                    "flex size-8 shrink-0 items-center justify-center rounded-full text-sm font-semibold",
                    isCompleted && "bg-brand-pink text-white",
                    isActive && "bg-brand-pink text-white",
                    state === "upcoming" &&
                      "border border-brand-border text-brand-muted",
                  )}
                >
                  {isCompleted ? (
                    <Check className="size-4" aria-hidden="true" />
                  ) : (
                    step.number
                  )}
                </span>
                <span
                  className={clsx(
                    "text-base",
                    isActive && "font-semibold text-brand-charcoal",
                    isCompleted && "text-brand-charcoal",
                    state === "upcoming" && "text-brand-muted",
                  )}
                >
                  {step.title}
                </span>
              </div>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
