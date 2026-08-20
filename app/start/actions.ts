"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import {
  startFormSchema,
  type StartFormValues,
} from "@/lib/validation/start-form";
import { createApplicantSession } from "@/lib/applicants/session-service";
import { requestApplicantRecovery } from "@/lib/applicants/recovery-service";

export type StartOnboardingActionResult = {
  error: string;
};

const RESUME_TOKEN_COOKIE_NAME = "pp_onboarding_v1";

// TODO: business has not yet decided the resume-link lifetime. 7 days is a
// placeholder default, not a final policy — revisit before launch.
const RESUME_TOKEN_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

export async function startOnboardingAction(
  input: StartFormValues,
): Promise<StartOnboardingActionResult> {
  const parsed = startFormSchema.safeParse(input);

  if (!parsed.success) {
    return {
      error: "Bitte überprüfen Sie Ihre Angaben und versuchen Sie es erneut.",
    };
  }

  const result = await createApplicantSession(parsed.data);

  if (!result.success) {
    return { error: result.error };
  }

  const cookieStore = await cookies();
  cookieStore.set({
    name: RESUME_TOKEN_COOKIE_NAME,
    value: result.resumeToken,
    httpOnly: true,
    secure: process.env.COOKIE_SECURE !== "false",
    sameSite: "lax",
    path: "/",
    maxAge: RESUME_TOKEN_COOKIE_MAX_AGE_SECONDS,
  });

  redirect(`/onboarding/${result.resumeTokenId}`);
}

// ---------------------------------------------------------------------
// Recovery request
// ---------------------------------------------------------------------
// Deliberately a separate action, not a modification of
// startOnboardingAction above — a different flow (no cookie, no
// redirect, always-neutral response) with its own input shape.

const NEUTRAL_RECOVERY_MESSAGE =
  "Falls zu dieser E-Mail-Adresse ein Vorgang existiert, haben wir Ihnen einen Link zum Fortsetzen gesendet. Bitte prüfen Sie Ihr Postfach.";

// Structural-only shape check for this one field — small enough to keep
// inline here rather than a separate lib/validation/ file, matching the
// same inline-schema precedent already used for Review's
// baseReviewInputSchema. No .strict(): unrecognized extra keys are
// silently stripped, consistent with startFormSchema's own default
// (non-strict) behavior.
const recoveryRequestSchema = z.object({
  email: z
    .string()
    .trim()
    .min(1, "E-Mail-Adresse ist erforderlich.")
    .email("Bitte geben Sie eine gültige E-Mail-Adresse ein."),
});

export type RequestRecoveryActionResult =
  | { success: true; message: string }
  | { success: false; error: string };

/**
 * Requests an applicant-recovery magic link. Once input validation
 * passes, this always returns the same neutral success shape — see
 * requestApplicantRecovery for why it never reveals whether the email
 * matched an existing applicant. Never sets a cookie, never redirects,
 * never consumes a recovery link (that's a separate, not-yet-built
 * route).
 */
export async function requestApplicantRecoveryAction(
  input: unknown,
): Promise<RequestRecoveryActionResult> {
  const parsed = recoveryRequestSchema.safeParse(input);

  if (!parsed.success) {
    return {
      success: false,
      error: "Bitte überprüfen Sie Ihre Angaben und versuchen Sie es erneut.",
    };
  }

  await requestApplicantRecovery(parsed.data.email);

  return { success: true, message: NEUTRAL_RECOVERY_MESSAGE };
}
