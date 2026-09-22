import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { consumeApplicantRecovery } from "@/lib/applicants/recovery-service";
import {
  TOTAL_ONBOARDING_STEPS,
  getStepById,
  getStepRoutePath,
} from "@/lib/onboarding/steps";

const RESUME_TOKEN_COOKIE_NAME = "pp_onboarding_v1";

// Same placeholder lifetime as /start's own cookie (see
// app/start/actions.ts) — business has not yet decided the resume-link
// lifetime, and a recovered session should carry the identical cookie
// policy as a freshly created one, not a different one.
const RESUME_TOKEN_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

const INVALID_RECOVERY_LINK_PATH = "/onboarding/recover/invalid";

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
 * lands, extracted from the route handler below so it's directly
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

/**
 * Magic-link consumption endpoint. A Route Handler, not a page — Next.js
 * only allows setting a cookie from a Server Function or Route Handler,
 * never during a Server Component's render, and this GET must set the
 * ordinary pp_onboarding_v1 HttpOnly cookie before redirecting (see the
 * discrepancy noted against lib/applicants/recovery-links.ts, which
 * still describes this route as a future page.tsx).
 *
 * Every failure path (invalid, expired, already-consumed, or malformed
 * token) redirects to the same neutral page as any other unusable
 * session — never a distinct message per condition.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  const { token } = await params;

  if (!token) {
    redirect(INVALID_RECOVERY_LINK_PATH);
  }

  const result = await consumeApplicantRecovery(token);

  if (!result.success) {
    redirect(INVALID_RECOVERY_LINK_PATH);
  }

  const cookieStore = await cookies();
  cookieStore.set({
    name: RESUME_TOKEN_COOKIE_NAME,
    value: result.resumeToken,
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: RESUME_TOKEN_COOKIE_MAX_AGE_SECONDS,
  });

  const targetStepNumber = resolveRecoveryRedirectStepNumber(result);

  redirect(getStepRoutePath(result.resumeTokenId, targetStepNumber));
}
