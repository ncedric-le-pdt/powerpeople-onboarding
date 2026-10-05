// Europe/Berlin civil-date helpers — the TypeScript twins of the T1
// database helpers in
// supabase/migrations/20261017110000_employment_v2_rpcs.sql
// (internal_berlin_date / internal_berlin_today /
// internal_prior_agency_window_start). The database stays the final
// authority (update_employment_v2 re-checks every rule against its own
// Berlin "today"); these exist so the applicant UI can show and validate
// the same calendar facts before the save round-trip. Both are pinned
// against the same test vectors (tests/unit/utils/berlin-date.test.ts
// mirrors tests/integration/database/employment-v2.test.ts).
//
// Pure, dependency-free, safe on server and client: every function takes
// its reference instant/date explicitly (defaulting to now only where
// stated), so callers decide where "today" comes from.

// en-CA is the one built-in Intl locale that formats as YYYY-MM-DD
// directly — the same formatting shortcut discovery-sweep-service.ts
// already uses, not a locale choice with any other significance.
const BERLIN_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Berlin",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Europe/Berlin civil date (YYYY-MM-DD) of an instant — never the UTC date. */
export function berlinDate(at: Date): string {
  return BERLIN_DATE_FORMATTER.format(at);
}

/** The business "today": the Europe/Berlin civil date of `now`. */
export function berlinToday(now: Date = new Date()): string {
  return berlinDate(now);
}

/** Europe/Berlin calendar year of `now` (1 January starts at 00:00 Berlin time, not UTC). */
export function berlinYear(now: Date = new Date()): number {
  return Number(berlinDate(now).slice(0, 4));
}

function daysInMonth(year: number, month: number): number {
  // Day 0 of the following month is the last day of `month` (1-based).
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Start (inclusive) of the rolling "previous 18 months" window for a given
 * Berlin today, with PostgreSQL's `date - interval '18 months'` semantics:
 * same day-of-month 18 months earlier, clamped to the end of a shorter
 * month (2026-08-31 -> 2025-02-28, 2025-08-30 -> 2024-02-29). Not
 * first-of-calendar-month semantics.
 */
export function priorAgencyWindowStart(todayIso: string): string {
  const match = ISO_DATE_PATTERN.exec(todayIso);
  if (!match) {
    throw new Error(`Invalid ISO date: ${todayIso}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  // Month index counted from year 0, minus 18 months.
  const shifted = year * 12 + (month - 1) - 18;
  const targetYear = Math.floor(shifted / 12);
  const targetMonth = (shifted % 12) + 1;
  const targetDay = Math.min(day, daysInMonth(targetYear, targetMonth));

  return `${String(targetYear).padStart(4, "0")}-${String(targetMonth).padStart(2, "0")}-${String(targetDay).padStart(2, "0")}`;
}
