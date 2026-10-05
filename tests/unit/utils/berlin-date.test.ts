import { describe, expect, test } from "vitest";
import {
  berlinDate,
  berlinToday,
  berlinYear,
  priorAgencyWindowStart,
} from "@/lib/utils/berlin-date";

// The same vectors tests/integration/database/employment-v2.test.ts pins
// for the T1 SQL helpers (internal_berlin_date /
// internal_prior_agency_window_start), so the TypeScript twins cannot
// drift from the database contract.

describe("berlinDate / berlinToday / berlinYear", () => {
  test.each([
    ["2026-12-31T22:59:59Z", "2026-12-31"], // 23:59:59 CET
    ["2026-12-31T23:00:00Z", "2027-01-01"], // 00:00 CET on 1 January
    ["2026-12-31T23:30:00Z", "2027-01-01"], // UTC still says 2026
    ["2027-01-01T00:30:00Z", "2027-01-01"],
    ["2026-03-28T22:59:59Z", "2026-03-28"], // before CET -> CEST
    ["2026-03-28T23:00:00Z", "2026-03-29"], // 00:00 CET on the DST day
    ["2026-03-29T00:30:00Z", "2026-03-29"], // 01:30 CET, hour before the switch
    ["2026-10-24T21:59:59Z", "2026-10-24"], // 23:59:59 CEST
    ["2026-10-24T22:00:00Z", "2026-10-25"], // 00:00 CEST on the DST end day
    ["2026-10-25T22:59:59Z", "2026-10-25"], // 23:59:59 CET
    ["2026-10-25T23:00:00Z", "2026-10-26"],
    ["2028-02-28T23:30:00Z", "2028-02-29"], // leap day
  ])("berlinDate(%s) = %s", (instant, expected) => {
    expect(berlinDate(new Date(instant))).toBe(expected);
    expect(berlinToday(new Date(instant))).toBe(expected);
  });

  test("the Berlin year flips at Berlin midnight, not UTC midnight", () => {
    expect(berlinYear(new Date("2026-12-31T22:59:59Z"))).toBe(2026);
    expect(berlinYear(new Date("2026-12-31T23:00:00Z"))).toBe(2027);
    expect(berlinYear(new Date("2026-12-31T23:30:00Z"))).toBe(2027);
  });
});

describe("priorAgencyWindowStart (rolling 18 months, month-end clamp)", () => {
  test.each([
    ["2026-08-31", "2025-02-28"], // month-end clamp
    ["2025-08-29", "2024-02-29"], // lands on a leap day
    ["2025-08-30", "2024-02-29"], // clamps to the leap day
    ["2025-08-31", "2024-02-29"],
    ["2026-03-31", "2024-09-30"],
    ["2026-10-31", "2025-04-30"],
    ["2026-02-28", "2024-08-28"],
    ["2024-02-29", "2022-08-29"], // today is a leap day
    ["2026-01-01", "2024-07-01"], // year boundary
    ["2027-01-01", "2025-07-01"],
    ["2026-07-15", "2025-01-15"],
    // Additional TS-only cases (same PostgreSQL semantics).
    ["2026-06-30", "2024-12-30"], // crosses a year boundary backwards
    ["2026-10-06", "2025-04-06"],
  ])("window start of %s is %s", (today, expected) => {
    expect(priorAgencyWindowStart(today)).toBe(expected);
  });

  test("rejects a malformed date", () => {
    expect(() => priorAgencyWindowStart("06.10.2026")).toThrow();
  });
});
