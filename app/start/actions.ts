"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  startFormSchema,
  type StartFormValues,
} from "@/lib/validation/start-form";
import { createApplicantSession } from "@/lib/applicants/session-service";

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
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: RESUME_TOKEN_COOKIE_MAX_AGE_SECONDS,
  });

  redirect(`/onboarding/${result.resumeTokenId}`);
}
