import { priorAgencyWindowStart } from "@/lib/utils/berlin-date";
import type { EmploymentFormValues } from "@/lib/onboarding/employment-schema";

// Pure helpers over the *stored* employment answers (T2). Shared by the
// Employment page (resume prefill), applicant Review (in-progress
// guidance) and their tests. No I/O — profile-service.ts's
// EmploymentDraft is structurally compatible with StoredEmploymentAnswers.
//
// Two deliberately separate concepts live here:
//
//   1. isEmploymentAnswersComplete — PERSISTED-ANSWER COMPLETENESS, the
//      exact twin of the T1 database predicate. Like the database, it does
//      not re-evaluate the moving 18-month window.
//   2. employmentNeedsRevisitToday — whether an IN-PROGRESS applicant must
//      go back to Beschäftigung today: (1) is false, or a saved
//      Vorbeschäftigung "Ja" period has since drifted completely outside
//      today's rolling 18-month window (isPriorAgencyOutsideWindow). This
//      is the T2 Review/UI decision; it intentionally adds the drift check
//      on top of (1) and is never applied to submitted/completed/archived
//      applicants.

export type StoredEmploymentAnswers = {
  currentStatus: string | null;
  otherCurrentStatus: string | null;
  desiredStartDate: string | null;
  hasSecondaryEmployment: boolean | null;
  /** The revised question ("Üben Sie aktuell eine Nebenbeschäftigung aus?") was answered; see EmploymentDraft. */
  secondaryEmploymentConfirmed: boolean;
  secondaryEmploymentType: string | null;
  secondaryEmploymentOther: string | null;
  secondaryEmployerName: string | null;
  apprenticeshipCompanyName: string | null;
  currentEmployerName: string | null;
  currentEmploymentType: string | null;
  hadTempAgencyEmployment18m: boolean | null;
  priorAgencyEmployerName: string | null;
  priorAgencyFrom: string | null;
  priorAgencyTo: string | null;
  priorAgencyClientName: string | null;
  hadShortTermEmploymentThisYear: boolean | null;
  shortTermEmploymentDays: number | null;
  shortTermEmploymentYear: number | null;
};

function isBlank(value: string | null): boolean {
  return value === null || value.trim() === "";
}

/**
 * UI-guidance twin of the T1 database predicate
 * public.internal_employment_answers_complete(applicant_id, today)
 * (supabase/migrations/20261017110000_employment_v2_rpcs.sql) — the same
 * checks in the same order, nothing more. It is NOT a second rule system:
 * Review only uses it to show the "Bitte ergänzen" notice and to disable
 * Absenden client-side; update_employment_v2 (and, from T6,
 * submit_applicant_onboarding) stay authoritative. Correspondence is
 * pinned by tests/integration/database/employment-answers-parity.test.ts.
 *
 * Like the database predicate, the 18-month window is deliberately NOT
 * re-checked here (an answer valid when saved stays complete as time
 * passes); the short-term answer must be for today's calendar year. The
 * window drift is a separate, in-progress-only concern — see
 * employmentNeedsRevisitToday.
 */
export function isEmploymentAnswersComplete(
  answers: StoredEmploymentAnswers,
  today: string,
): boolean {
  const year = Number(today.slice(0, 4));

  // Existing employment answers (same rules update_employment enforces).
  if (answers.currentStatus === null) return false;
  if (answers.currentStatus === "other" && isBlank(answers.otherCurrentStatus)) return false;
  if (answers.currentStatus === "apprentice" && isBlank(answers.apprenticeshipCompanyName)) {
    return false;
  }
  if (answers.hasSecondaryEmployment === null) return false;
  // Reconfirmation (twin of internal_employment_answers_complete): an older Ja was given for a question that
  // also covered a main employment; it only counts once the revised question was answered. Nein never needs it.
  if (answers.hasSecondaryEmployment && !answers.secondaryEmploymentConfirmed) return false;
  if (answers.hasSecondaryEmployment && answers.secondaryEmploymentType === null) return false;
  if (answers.secondaryEmploymentType === "other" && isBlank(answers.secondaryEmploymentOther)) {
    return false;
  }
  // A stored name only counts while a typed Nebenbeschäftigung is answered.
  if (
    answers.hasSecondaryEmployment &&
    answers.secondaryEmploymentType !== null &&
    isBlank(answers.secondaryEmployerName)
  ) {
    return false;
  }

  // Hauptbeschäftigung / Werkstudent.
  if (
    answers.currentStatus === "employed" &&
    (isBlank(answers.currentEmployerName) || answers.currentEmploymentType === null)
  ) {
    return false;
  }
  if (answers.currentStatus === "working_student" && isBlank(answers.currentEmployerName)) {
    return false;
  }

  // Vorbeschäftigung.
  if (answers.hadTempAgencyEmployment18m === null) return false;
  if (
    answers.hadTempAgencyEmployment18m &&
    (isBlank(answers.priorAgencyEmployerName) ||
      isBlank(answers.priorAgencyClientName) ||
      answers.priorAgencyFrom === null ||
      answers.priorAgencyTo === null ||
      answers.priorAgencyFrom > answers.priorAgencyTo ||
      answers.priorAgencyTo > today)
  ) {
    return false;
  }

  // Kurzfristige Beschäftigung (current calendar year only).
  if (
    answers.hadShortTermEmploymentThisYear === null ||
    answers.shortTermEmploymentYear !== year
  ) {
    return false;
  }
  if (
    answers.hadShortTermEmploymentThisYear &&
    (answers.shortTermEmploymentDays === null ||
      answers.shortTermEmploymentDays < 1 ||
      answers.shortTermEmploymentDays > 366)
  ) {
    return false;
  }

  return true;
}

/**
 * A stored Ja exists from before the question was reworded to "Üben Sie aktuell eine Nebenbeschäftigung
 * aus?". It is kept as stored but is NOT prefilled: the applicant answers the revised question explicitly.
 */
export function isSecondaryReconfirmationNeeded(answers: StoredEmploymentAnswers): boolean {
  return answers.hasSecondaryEmployment === true && !answers.secondaryEmploymentConfirmed;
}

/**
 * A short-term answer exists but was given for a different calendar year
 * (typically: answered in December, resumed in January). It must be
 * answered again — never silently carried over to the new year.
 */
export function isShortTermAnswerStale(answers: StoredEmploymentAnswers, year: number): boolean {
  return answers.hadShortTermEmploymentThisYear !== null && answers.shortTermEmploymentYear !== year;
}

/**
 * A previously saved Vorbeschäftigung "Ja" period no longer overlaps the
 * rolling 18-month window (time has passed since it was saved). The
 * answer is kept as saved — never converted to "Nein" — but the
 * applicant must update it before the step can be saved again.
 */
export function isPriorAgencyOutsideWindow(
  answers: StoredEmploymentAnswers,
  today: string,
): boolean {
  return (
    answers.hadTempAgencyEmployment18m === true &&
    answers.priorAgencyTo !== null &&
    answers.priorAgencyTo < priorAgencyWindowStart(today)
  );
}

/**
 * T2 Review/UI decision for an IN-PROGRESS applicant: must Beschäftigung
 * be revisited before submitting, as of Berlin `today`?
 *
 * true when the persisted answers are incomplete under the T1 contract
 * (missing T2 answers, or a short-term answer for another calendar year),
 * OR a saved Vorbeschäftigung "Ja" period no longer overlaps today's
 * rolling 18-month window. The saved answer itself is never changed; the
 * applicant updates or reconfirms it in the form. Callers must only apply
 * this to in-progress applicants — historical submitted/completed/archived
 * applicants are never re-evaluated against a moving window.
 */
export function employmentNeedsRevisitToday(
  answers: StoredEmploymentAnswers,
  today: string,
): boolean {
  return !isEmploymentAnswersComplete(answers, today) || isPriorAgencyOutsideWindow(answers, today);
}

function booleanToYesNo(value: boolean | null): string {
  if (value === null) return "";
  return value ? "yes" : "no";
}

/**
 * Stored answers -> Employment form defaults (resume/edit). A short-term
 * answer from another calendar year is NOT prefilled (neither Ja/Nein nor
 * the days), so the applicant has to answer explicitly for `year`. An
 * unconfirmed older Nebenbeschäftigung "Ja" is not prefilled either (the type
 * and employer entered with it are in the defaults, but the form clears them while the block is hidden), so the
 * applicant has to choose again and, for Ja, enter the details afresh.
 */
export function toEmploymentFormValues(
  answers: StoredEmploymentAnswers | null,
  year: number,
): EmploymentFormValues {
  const shortTermCurrent = answers !== null && !isShortTermAnswerStale(answers, year);

  return {
    currentStatus: answers?.currentStatus ?? "",
    otherCurrentStatus: answers?.otherCurrentStatus ?? "",
    desiredStartDate: answers?.desiredStartDate ?? "",
    hasSecondaryEmployment:
      answers !== null && isSecondaryReconfirmationNeeded(answers)
        ? ""
        : booleanToYesNo(answers?.hasSecondaryEmployment ?? null),
    secondaryEmploymentType: answers?.secondaryEmploymentType ?? "",
    secondaryEmploymentOther: answers?.secondaryEmploymentOther ?? "",
    secondaryEmployerName: answers?.secondaryEmployerName ?? "",
    apprenticeshipCompanyName: answers?.apprenticeshipCompanyName ?? "",
    currentEmployerName: answers?.currentEmployerName ?? "",
    currentEmploymentType: answers?.currentEmploymentType ?? "",
    hadTempAgencyEmployment18m: booleanToYesNo(answers?.hadTempAgencyEmployment18m ?? null),
    priorAgencyEmployerName: answers?.priorAgencyEmployerName ?? "",
    priorAgencyFrom: answers?.priorAgencyFrom ?? "",
    priorAgencyTo: answers?.priorAgencyTo ?? "",
    priorAgencyClientName: answers?.priorAgencyClientName ?? "",
    hadShortTermEmploymentThisYear: shortTermCurrent
      ? booleanToYesNo(answers.hadShortTermEmploymentThisYear)
      : "",
    shortTermEmploymentDays:
      shortTermCurrent && answers.shortTermEmploymentDays !== null
        ? String(answers.shortTermEmploymentDays)
        : "",
  };
}
