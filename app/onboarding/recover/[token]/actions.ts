"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { consumeApplicantRecovery } from "@/lib/applicants/recovery-service";
import { resolveRecoveryRedirectStepNumber } from "@/lib/applicants/recovery-redirect";
import { getStepRoutePath } from "@/lib/onboarding/steps";

const RESUME_TOKEN_COOKIE_NAME = "pp_onboarding_v1";

// Same placeholder lifetime as /start's own cookie (see
// app/start/actions.ts) — business has not yet decided the resume-link
// lifetime, and a recovered session should carry the identical cookie
// policy as a freshly created one, not a different one.
const RESUME_TOKEN_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

const INVALID_RECOVERY_LINK_PATH = "/onboarding/recover/invalid";

/**
 * Server Action — the ONLY point that actually consumes a recovery/
 * invitation token, establishes the resume-token cookie, and redirects
 * into onboarding. Bound to a specific token by the confirmation page
 * (see page.tsx) and invoked exclusively via an explicit, user-
 * initiated button click (see components/onboarding/continue-recovery-
 * button.tsx) — never automatically on page load. This closes the gap
 * that previously let an email-security link scanner, a mail client's
 * link preview/prefetch, or a duplicate/concurrent GET silently consume
 * a one-time token before the real applicant ever clicked anything: a
 * GET of the confirmation page now does nothing at all to the token or
 * the applicant's session, no matter how many times or how many
 * different requests hit it.
 *
 * CSRF: this is a plain Next.js Server Action, invoked directly from a
 * "use client" component exactly the way startOnboardingAction and
 * requestApplicantRecoveryAction already are in this codebase (see
 * components/start-form.tsx, components/recovery-form.tsx) — every
 * Server Action invocation, regardless of whether it's called directly
 * or bound to a <form>, carries Next's own built-in Origin-header check
 * on its POST. No separate CSRF token is introduced here, matching that
 * existing, already-reviewed precedent for the equivalent unauthenticated,
 * session-establishing/mutating operations.
 *
 * The token itself never passes through the browser as a readable value:
 * `.bind(null, token)` in page.tsx uses Next's encrypted closure-
 * argument mechanism — only the resulting bound action reference (not
 * the raw token) is passed as a prop into the Client Component that
 * calls it.
 *
 * Every failure path (invalid, expired, already-consumed, or malformed
 * token) redirects to the same neutral page as any other unusable
 * session — never a distinct message per condition, exactly as before
 * this change. A second submission against an already-consumed token
 * fails exactly the same way: consumeApplicantRecovery's own atomicity
 * (see the migration) is completely unchanged by this file — only WHEN
 * it gets called has moved, from GET to this explicit action.
 */
export async function continueRecoveryAction(token: string): Promise<void> {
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
