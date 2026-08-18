import { describe, expect, test } from "vitest";
import { calculateAge } from "@/lib/utils/age";

describe("calculateAge", () => {
  test("exact birthday today counts as the new age, not one day early", () => {
    expect(calculateAge("2010-08-06", new Date(Date.UTC(2026, 7, 6)))).toBe(16);
  });

  test("the day before a birthday is still the previous age", () => {
    expect(calculateAge("2010-08-07", new Date(Date.UTC(2026, 7, 6)))).toBe(15);
  });

  test("the day after a birthday is already the new age", () => {
    expect(calculateAge("2010-08-05", new Date(Date.UTC(2026, 7, 6)))).toBe(16);
  });

  test("a birth month later in the year than the reference month has not yet had its birthday", () => {
    expect(calculateAge("2010-12-01", new Date(Date.UTC(2026, 7, 6)))).toBe(15);
  });

  test("a birth month earlier in the year than the reference month has already had its birthday", () => {
    expect(calculateAge("2010-01-01", new Date(Date.UTC(2026, 7, 6)))).toBe(16);
  });

  test("does not naively divide by 365 — a leap-year-heavy span still gives the exact calendar age", () => {
    // 1990-05-15 to 2026-08-06 spans several leap years; a 365-day-based
    // approximation would drift, but calendar-accurate math must not.
    expect(calculateAge("1990-05-15", new Date(Date.UTC(2026, 7, 6)))).toBe(36);
  });

  test("newborn (born today) is age 0", () => {
    expect(calculateAge("2026-08-06", new Date(Date.UTC(2026, 7, 6)))).toBe(0);
  });

  test("defaults to the current date when no reference date is given", () => {
    const eighteenYearsAgo = new Date();
    eighteenYearsAgo.setUTCFullYear(eighteenYearsAgo.getUTCFullYear() - 18);
    const iso = eighteenYearsAgo.toISOString().slice(0, 10);
    expect(calculateAge(iso)).toBe(18);
  });

  test("returns NaN for a malformed date rather than throwing", () => {
    expect(Number.isNaN(calculateAge("not-a-date", new Date(Date.UTC(2026, 7, 6))))).toBe(true);
  });

  test("Feb 29 birthday, evaluated against a non-leap-year reference date of Feb 28, has not yet occurred", () => {
    expect(calculateAge("2008-02-29", new Date(Date.UTC(2026, 1, 28)))).toBe(17);
  });

  test("Feb 29 birthday, evaluated against a reference date of Mar 1, has already occurred", () => {
    expect(calculateAge("2008-02-29", new Date(Date.UTC(2026, 2, 1)))).toBe(18);
  });
});
