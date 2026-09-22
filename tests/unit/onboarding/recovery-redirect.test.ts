import { describe, expect, test, vi } from "vitest";
import { resolveRecoveryRedirectStepNumber } from "@/app/onboarding/recover/[token]/route";

vi.mock("server-only", () => ({}));

describe("resolveRecoveryRedirectStepNumber", () => {
  test("currentStep === 1, no redirectTarget, non-terminal status -> welcome (step 1)", () => {
    const stepNumber = resolveRecoveryRedirectStepNumber({
      redirectTarget: null,
      status: "in_progress",
      currentStep: 1,
    });

    expect(stepNumber).toBe(1);
  });

  test("currentStep >= 2 still resumes at currentStep + 1", () => {
    const stepNumber = resolveRecoveryRedirectStepNumber({
      redirectTarget: null,
      status: "in_progress",
      currentStep: 2,
    });

    expect(stepNumber).toBe(3);
  });

  test("currentStep + 1 is bounded by TOTAL_ONBOARDING_STEPS", () => {
    const stepNumber = resolveRecoveryRedirectStepNumber({
      redirectTarget: null,
      status: "in_progress",
      currentStep: 8,
    });

    expect(stepNumber).toBe(8);
  });

  test("redirectTarget === 'documents' takes precedence over currentStep === 1", () => {
    const stepNumber = resolveRecoveryRedirectStepNumber({
      redirectTarget: "documents",
      status: "in_progress",
      currentStep: 1,
    });

    expect(stepNumber).toBe(7); // documents step number
  });

  test("redirectTarget === 'documents' takes precedence over terminal status too", () => {
    const stepNumber = resolveRecoveryRedirectStepNumber({
      redirectTarget: "documents",
      status: "submitted",
      currentStep: 8,
    });

    expect(stepNumber).toBe(7);
  });

  test.each(["submitted", "completed", "archived"])(
    "terminal status '%s' takes precedence over currentStep === 1 -> review",
    (status) => {
      const stepNumber = resolveRecoveryRedirectStepNumber({
        redirectTarget: null,
        status,
        currentStep: 1,
      });

      expect(stepNumber).toBe(8); // review step number
    },
  );

  test("terminal status takes precedence over currentStep >= 2 too", () => {
    const stepNumber = resolveRecoveryRedirectStepNumber({
      redirectTarget: null,
      status: "completed",
      currentStep: 4,
    });

    expect(stepNumber).toBe(8);
  });
});
