"use server";

import { cookies } from "next/headers";
import { z } from "zod";
import {
  employmentSchema,
  toEmploymentPayload,
  type EmploymentFormValues,
} from "@/lib/onboarding/employment-schema";
import { verifyApplicantSession } from "@/lib/applicants/session-verification";
import { saveEmployment, saveEmploymentCurrentStatus } from "@/lib/applicants/profile-service";
import { CURRENT_STATUS_VALUES } from "@/lib/onboarding/employment-options";

const RESUME_TOKEN_COOKIE_NAME = "pp_onboarding_v1";
const resumeTokenIdSchema = z.uuid();

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

export type SaveEmploymentActionResult =
  | { success: true }
  | { success: false; error: string };

export async function saveEmploymentAction(
  resumeTokenId: string,
  input: EmploymentFormValues,
): Promise<SaveEmploymentActionResult> {
  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const parsedInput = employmentSchema.safeParse(input);
  if (!parsedInput.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  // Never trust an applicantId supplied by the browser (and none is
  // accepted here — there's no such parameter). Identity is re-derived
  // from resumeTokenId + the HttpOnly cookie + a fresh session
  // verification, exactly like every page load does. This runs on every
  // save, independent of whatever the page already checked.
  const cookieStore = await cookies();
  const rawToken = cookieStore.get(RESUME_TOKEN_COOKIE_NAME)?.value;

  if (!rawToken) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const session = await verifyApplicantSession(
    parsedResumeTokenId.data,
    rawToken,
  );

  if (!session.valid) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const result = await saveEmployment(
    session.applicantId,
    toEmploymentPayload(parsedInput.data),
  );

  if (!result.success) {
    return { success: false, error: result.error };
  }

  return { success: true };
}

export type PersistEmploymentCurrentStatusActionResult =
  | { success: true }
  | { success: false; error: string };

/**
 * Ticket 5.13.1: called the moment the applicant selects
 * school_student/university_student in the Employment step's status
 * Select, before the rest of the form is filled in or saved — persists
 * only current_status, so the certificate upload card can become real
 * (a server-seeded requirement row) immediately instead of waiting for
 * "Speichern und weiter". Same identity/session verification as
 * saveEmploymentAction; deliberately does not accept or touch any other
 * Employment field.
 */
export async function persistEmploymentCurrentStatusAction(
  resumeTokenId: string,
  currentStatus: string,
): Promise<PersistEmploymentCurrentStatusActionResult> {
  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  if (!CURRENT_STATUS_VALUES.has(currentStatus)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const cookieStore = await cookies();
  const rawToken = cookieStore.get(RESUME_TOKEN_COOKIE_NAME)?.value;

  if (!rawToken) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const session = await verifyApplicantSession(
    parsedResumeTokenId.data,
    rawToken,
  );

  if (!session.valid) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const result = await saveEmploymentCurrentStatus(session.applicantId, currentStatus);

  if (!result.success) {
    return { success: false, error: result.error };
  }

  return { success: true };
}
