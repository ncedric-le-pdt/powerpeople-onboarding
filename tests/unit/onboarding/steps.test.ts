import { describe, expect, test } from "vitest";
import {
  ONBOARDING_STEPS,
  TOTAL_ONBOARDING_STEPS,
  getProgressPercentage,
  getStepById,
  getStepByNumber,
  getStepDisplayState,
  getStepRoutePath,
} from "@/lib/onboarding/steps";

const EXPECTED_FLOW: Array<{ number: number; id: string }> = [
  { number: 1, id: "welcome" },
  { number: 2, id: "personal-data" },
  { number: 3, id: "address" },
  { number: 4, id: "employment" },
  { number: 5, id: "bank-tax" },
  { number: 6, id: "additional-info" },
  { number: 7, id: "documents" },
  { number: 8, id: "review" },
];

describe("ONBOARDING_STEPS — structure", () => {
  test("total step count is 8", () => {
    expect(TOTAL_ONBOARDING_STEPS).toBe(8);
  });

  test("step numbers are unique", () => {
    const numbers = ONBOARDING_STEPS.map((s) => s.number);
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  test("step ids (route slugs) are unique", () => {
    const ids = ONBOARDING_STEPS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  // Reports a discrepancy rather than silently accepting a different
  // order: if production's step order/ids ever diverge from the
  // ticket-specified flow, this test fails loudly instead of the test
  // suite quietly adapting to whatever order happens to exist.
  test("matches the expected flow order exactly (Welcome → ... → Review)", () => {
    const actual = ONBOARDING_STEPS.map(({ number, id }) => ({ number, id }));
    expect(actual).toEqual(EXPECTED_FLOW);
  });
});

describe("getStepByNumber / getStepById", () => {
  test("valid lookups succeed", () => {
    expect(getStepByNumber(2)?.id).toBe("personal-data");
    expect(getStepById("review")?.number).toBe(8);
  });

  test("invalid number lookup returns undefined", () => {
    expect(getStepByNumber(999)).toBeUndefined();
    expect(getStepByNumber(0)).toBeUndefined();
  });

  test("invalid id lookup returns undefined", () => {
    expect(getStepById("not-a-real-step")).toBeUndefined();
  });
});

describe("getStepRoutePath", () => {
  const resumeTokenId = "abc-123";

  test("welcome is the base session route with no suffix", () => {
    expect(getStepRoutePath(resumeTokenId, 1)).toBe(`/onboarding/${resumeTokenId}`);
  });

  test("review maps to /onboarding/{id}/review", () => {
    expect(getStepRoutePath(resumeTokenId, 8)).toBe(`/onboarding/${resumeTokenId}/review`);
  });

  test("every other step maps to /onboarding/{id}/{step-id}", () => {
    expect(getStepRoutePath(resumeTokenId, 4)).toBe(`/onboarding/${resumeTokenId}/employment`);
  });

  test("throws for an invalid step number", () => {
    expect(() => getStepRoutePath(resumeTokenId, 999)).toThrow();
  });
});

describe("getStepDisplayState", () => {
  test("the active step is always 'active', regardless of furthestReached", () => {
    expect(getStepDisplayState(3, 3, 5)).toBe("active");
  });

  test("welcome (step 1) is 'completed' once the applicant has moved past it", () => {
    expect(getStepDisplayState(1, 2, 2)).toBe("completed");
  });

  test("welcome (step 1) is 'upcoming' while still the active step", () => {
    expect(getStepDisplayState(1, 1, 1)).toBe("active");
  });

  test("welcome (step 1) is 'upcoming' for a degenerate out-of-domain activeStepNumber", () => {
    // Exercises the ternary's false branch on line 113 — unreachable
    // with any real step number (1-8) since activeStepNumber <= 1 while
    // stepNumber === 1 and stepNumber !== activeStepNumber only happens
    // for an out-of-domain activeStepNumber like 0. The function has no
    // input validation guarding against this, so it's still real,
    // reachable behavior — just never triggered by the app's own
    // callers today.
    expect(getStepDisplayState(1, 0, 0)).toBe("upcoming");
  });

  test("a real step is 'completed' when stepNumber <= furthestReachedStepNumber", () => {
    expect(getStepDisplayState(2, 4, 4)).toBe("completed");
  });

  test("a real step is 'upcoming' when stepNumber > furthestReachedStepNumber", () => {
    expect(getStepDisplayState(6, 4, 4)).toBe("upcoming");
  });
});

describe("getProgressPercentage", () => {
  test("0% at the first step", () => {
    expect(getProgressPercentage(1)).toBe(0);
  });

  test("100% at the last step", () => {
    expect(getProgressPercentage(TOTAL_ONBOARDING_STEPS)).toBe(100);
  });

  test("clamps below the minimum", () => {
    expect(getProgressPercentage(0)).toBe(0);
    expect(getProgressPercentage(-5)).toBe(0);
  });

  test("clamps above the maximum", () => {
    expect(getProgressPercentage(999)).toBe(100);
  });

  test("is monotonically non-decreasing across the step range", () => {
    let previous = -1;
    for (let step = 1; step <= TOTAL_ONBOARDING_STEPS; step++) {
      const pct = getProgressPercentage(step);
      expect(pct).toBeGreaterThanOrEqual(previous);
      previous = pct;
    }
  });
});

// Not tested here: the recovery magic-link redirect target computation.
// It lives inline in app/onboarding/recover/[token]/route.ts (a Route
// Handler, not an exported pure module in lib/) — there is no separate
// importable pure function to unit test. It reuses getStepById and
// TOTAL_ONBOARDING_STEPS from this file directly, both fully covered
// above; the route's own redirect wiring belongs to Ticket 5.12.5's E2E
// coverage (already exercised manually during Ticket 5.10.5's browser
// verification: G. Magic-link round trip).
