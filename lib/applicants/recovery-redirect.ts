import { TOTAL_ONBOARDING_STEPS, getStepById } from "@/lib/onboarding/steps";

// Recovery never changes status or current_step (see the migration), so
// these are exactly the applicant_status_enum values Review already
// renders read-only for — landing here always sends them to Review
// regardless of current_step, per this ticket's requirement.
const TERMINAL_STATUSES = new Set(["submitted", "completed", "archived"]);

export type RecoveryRedirectInput = {
  redirectTarget: string | null;
  status: string;
  currentStep: number;
};

/**
 * Pure precedence logic for where a consumed recovery/invitation token
 * lands — a plain function, not co-located with the "use server" action
 * that calls it (app/onboarding/recover/[token]/actions.ts), since a
 * "use server" file may only export async functions. Directly
 * unit-testable without mocking next/navigation's redirect() (which
 * throws a special control-flow error, not something this codebase has
 * any existing convention for mocking).
 *
 * Precedence, highest first:
 *   A. redirectTarget === "documents" — reminder-issued token (automatic
 *      48h reminder or Office's "Nachreichung anfordern") — always
 *      Documents, regardless of current_step or status, since that's
 *      the one place the applicant can act on what the reminder was
 *      actually about. Takes precedence over the terminal-status branch:
 *      a submitted applicant with an open document request still needs
 *      to reach Documents, not the read-only Review page.
 *   B. Terminal status (submitted/completed/archived) — always Review.
 *   C. currentStep === 1 — nothing has been completed yet
 *      (applicants.current_step is DB-constrained to >= 1, defaulting to
 *      exactly 1 — see the schema migration's own check constraint).
 *      True both for a freshly Zvoove-imported applicant and for a
 *      self-service recovery request from someone who signed up but
 *      never did anything — deliberately not distinguished: current_step
 *      === 1 always means "show welcome", regardless of which link type
 *      produced this token. Welcome itself has no save action and is
 *      therefore never reflected by current_step (see
 *      lib/onboarding/steps.ts's own documented exception for step 1),
 *      so this is the one case the unconditional "+1" below would
 *      otherwise incorrectly skip.
 *   D. Otherwise — currentStep + 1, bounded by TOTAL_ONBOARDING_STEPS.
 */
export function resolveRecoveryRedirectStepNumber(input: RecoveryRedirectInput): number {
  if (input.redirectTarget === "documents") {
    const documentsStep = getStepById("documents");
    if (!documentsStep) {
      throw new Error("Missing 'documents' step configuration");
    }
    return documentsStep.number;
  }

  if (TERMINAL_STATUSES.has(input.status)) {
    const reviewStep = getStepById("review");
    if (!reviewStep) {
      throw new Error("Missing 'review' step configuration");
    }
    return reviewStep.number;
  }

  if (input.currentStep === 1) {
    return 1;
  }

  return Math.min(input.currentStep + 1, TOTAL_ONBOARDING_STEPS);
}
