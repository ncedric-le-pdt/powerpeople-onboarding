"use server";

import { cookies } from "next/headers";
import { z } from "zod";
import {
  createEmploymentSchema,
  toEmploymentPayload,
  type EmploymentFormValues,
} from "@/lib/onboarding/employment-schema";
import { verifyApplicantSession } from "@/lib/applicants/session-verification";
import {
  saveEmployment,
  saveEmploymentCurrentStatus,
  SHORT_TERM_YEAR_CHANGED_MESSAGE,
} from "@/lib/applicants/profile-service";
import { CURRENT_STATUS_VALUES, SECONDARY_QUESTION_VERSION } from "@/lib/onboarding/employment-options";
import { berlinToday, berlinYear } from "@/lib/utils/berlin-date";

const RESUME_TOKEN_COOKIE_NAME = "pp_onboarding_v1";
const resumeTokenIdSchema = z.uuid();

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

export type SaveEmploymentActionResult =
  | { success: true }
  | { success: false; error: string; code?: "year_changed" };

const shortTermEmploymentYearSchema = z.number().int();

/**
 * `shortTermEmploymentYear` is the calendar year the form showed the
 * applicant in "Kurzfristige Beschäftigung im Jahr {year}" (from the
 * page render). The Berlin today/year used for validation is computed
 * here, freshly, on the server — never taken from the browser. If the
 * shown year is no longer the current Berlin year (the form was opened
 * before New Year), the save is refused with code "year_changed" so the
 * question is asked again for the new year; update_employment_v2
 * performs the same check itself (P0006) as the final authority.
 *
 * `secondaryQuestionVersion` is the wording marker of the form that produced `input`. The answer to the
 * Nebenbeschäftigung question is confirmed (secondary_employment_confirmed_at) ONLY when it equals
 * SECONDARY_QUESTION_VERSION exactly and `input` passed the full employment validation (which requires an
 * explicit Ja/Nein). A missing or different value - a form rendered before the question was reworded, an older
 * client, a tampered request - still saves, but never confirms, so an old Ja stays unconfirmed and the
 * applicant has to answer the revised question before the final submission (the guard and the database gate).
 */
export async function saveEmploymentAction(
  resumeTokenId: string,
  input: EmploymentFormValues,
  shortTermEmploymentYear: number,
  secondaryQuestionVersion?: unknown,
): Promise<SaveEmploymentActionResult> {
  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const parsedYear = shortTermEmploymentYearSchema.safeParse(shortTermEmploymentYear);
  if (!parsedYear.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const now = new Date();
  const dateContext = { today: berlinToday(now), year: berlinYear(now) };

  const parsedInput = createEmploymentSchema(dateContext).safeParse(input);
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

  if (parsedYear.data !== dateContext.year) {
    return { success: false, error: SHORT_TERM_YEAR_CHANGED_MESSAGE, code: "year_changed" };
  }

  const result = await saveEmployment(
    session.applicantId,
    toEmploymentPayload(parsedInput.data, parsedYear.data),
    // Strict equality on purpose: no coercion, no trimming, no prefix match.
    { secondaryQuestionConfirmed: secondaryQuestionVersion === SECONDARY_QUESTION_VERSION },
  );

  if (!result.success) {
    return result.code
      ? { success: false, error: result.error, code: result.code }
      : { success: false, error: result.error };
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
