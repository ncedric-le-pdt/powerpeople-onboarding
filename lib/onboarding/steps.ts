export type OnboardingStep = {
  id: string;
  number: number;
  title: string;
  shortTitle: string;
};

// Central source of truth for wizard step order, ids, and labels. Every
// component (progress bar, step list, welcome step) reads from this list
// instead of hardcoding step names or counts, so the wizard can be
// reordered or relabeled here without touching component code.
//
// Grouping matches the columns already defined in
// supabase/migrations/20260724140000_create_applicant_onboarding_schema.sql
// (applicant_profiles): personal data + current status → "personal-data";
// address → "address"; employment preferences + tax/employment
// classification → "employment"; bank details → "bank-tax" (health
// insurance was deliberately excluded from bank-tax — see
// 20260731032217_bank_details_access.sql); insurance + residence/work
// permission → "additional-info" ("Weitere Angaben", Ticket 5.7;
// restructured in Ticket 5.11.6A, which also removed Emergency Contact
// from this step entirely); the separate applicant_documents table →
// "documents". Declaration fields aren't assigned to a specific step
// yet — they belong to the future Review/Submit step, not to
// "additional-info".
export const ONBOARDING_STEPS: OnboardingStep[] = [
  {
    id: "welcome",
    number: 1,
    title: "Willkommen",
    shortTitle: "Start",
  },
  {
    id: "personal-data",
    number: 2,
    title: "Persönliche Angaben",
    shortTitle: "Persönlich",
  },
  {
    id: "address",
    number: 3,
    title: "Adresse und Kontakt",
    shortTitle: "Adresse",
  },
  {
    id: "employment",
    number: 4,
    title: "Beschäftigungsangaben",
    shortTitle: "Beschäftigung",
  },
  {
    id: "bank-tax",
    number: 5,
    title: "Bank- und Steuerangaben",
    shortTitle: "Bank & Steuer",
  },
  {
    id: "additional-info",
    number: 6,
    title: "Weitere Angaben",
    shortTitle: "Weitere Angaben",
  },
  {
    id: "documents",
    number: 7,
    title: "Dokumente",
    shortTitle: "Dokumente",
  },
  {
    id: "review",
    number: 8,
    title: "Prüfen und absenden",
    shortTitle: "Abschluss",
  },
];

export const TOTAL_ONBOARDING_STEPS = ONBOARDING_STEPS.length;

export function getStepByNumber(number: number): OnboardingStep | undefined {
  return ONBOARDING_STEPS.find((step) => step.number === number);
}

export function getStepById(id: string): OnboardingStep | undefined {
  return ONBOARDING_STEPS.find((step) => step.id === id);
}

export type StepState = "completed" | "active" | "upcoming";

// "Active" is which page the applicant is currently looking at (derived
// from the route, e.g. the personal-data page always shows step 2 as
// active).
//
// current_step's one consistent definition: the highest onboarding step
// the applicant has SUCCESSFULLY COMPLETED. A successful personal-data
// save sets it to at least 2 (greatest(current_step, 2)) — meaning step
// 2 itself is done, not merely "reached". Real form steps are therefore
// "completed" whenever stepNumber <= current_step (inclusive) — this is
// what makes a saved step correctly show as completed later, e.g. from
// a future address route once current_step is 2.
//
// Step 1 (welcome) is the one exception: it's purely informational, has
// no save action, and current_step never reflects anything about it. So
// welcome is treated separately — completed once the applicant has
// navigated to any later route, regardless of current_step.
export function getStepDisplayState(
  stepNumber: number,
  activeStepNumber: number,
  furthestReachedStepNumber: number,
): StepState {
  if (stepNumber === activeStepNumber) return "active";

  if (stepNumber === 1) {
    return activeStepNumber > 1 ? "completed" : "upcoming";
  }

  return stepNumber <= furthestReachedStepNumber ? "completed" : "upcoming";
}

/**
 * Route path for a given step number. Every step id doubles as its own
 * route segment (`/onboarding/{resumeTokenId}/{id}`) except "welcome",
 * which is the base session route with no suffix (see
 * app/onboarding/[resumeTokenId]/page.tsx) — the one exception existing
 * hardcoded hrefs (e.g. review-service.ts's editHref) never needed to
 * handle, since none of them ever link back to welcome or review.
 */
export function getStepRoutePath(resumeTokenId: string, stepNumber: number): string {
  const step = getStepByNumber(stepNumber);
  if (!step) {
    throw new Error(`Missing step configuration for step number ${stepNumber}`);
  }
  if (step.id === "welcome") {
    return `/onboarding/${resumeTokenId}`;
  }
  return `/onboarding/${resumeTokenId}/${step.id}`;
}

// 0% at the first step (nothing done yet), 100% once the last step is
// reached — not a fraction of "steps visited so far", which would never
// actually reach 100%.
export function getProgressPercentage(currentStepNumber: number): number {
  if (TOTAL_ONBOARDING_STEPS <= 1) return 100;
  const clamped = Math.min(
    Math.max(currentStepNumber, 1),
    TOTAL_ONBOARDING_STEPS,
  );
  return Math.round(((clamped - 1) / (TOTAL_ONBOARDING_STEPS - 1)) * 100);
}
