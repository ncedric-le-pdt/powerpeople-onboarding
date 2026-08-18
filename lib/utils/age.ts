// Calendar-accurate age calculation — shared by any onboarding/office
// code that needs "how old is this person as of a given date", so the
// same month/day comparison logic is never duplicated or approximated
// (e.g. via a naive `365 * years` day count, which drifts on leap
// years and gives the wrong answer right around a birthday).

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Age in whole years as of `referenceDate` (defaults to now), computed
 * in UTC to match this project's own date-handling convention
 * (lib/onboarding/personal-data-schema.ts's isValidCalendarDate/
 * isNotFutureDate). A birthday exactly on referenceDate already counts
 * as that age (turns 16 on their 16th birthday, not the day after).
 *
 * `dateOfBirth` must already be a well-formed "YYYY-MM-DD" string —
 * callers are expected to validate that separately (e.g. via
 * isValidCalendarDate) before calling this; a malformed value returns
 * NaN rather than throwing, so a caller that forgets to guard still
 * fails safe (NaN >= 16 is false, never silently true).
 */
export function calculateAge(dateOfBirth: string, referenceDate: Date = new Date()): number {
  if (!ISO_DATE_PATTERN.test(dateOfBirth)) {
    return NaN;
  }

  const [year, month, day] = dateOfBirth.split("-").map(Number);
  const referenceYear = referenceDate.getUTCFullYear();
  const referenceMonth = referenceDate.getUTCMonth() + 1;
  const referenceDay = referenceDate.getUTCDate();

  let age = referenceYear - year;
  if (referenceMonth < month || (referenceMonth === month && referenceDay < day)) {
    age -= 1;
  }
  return age;
}
