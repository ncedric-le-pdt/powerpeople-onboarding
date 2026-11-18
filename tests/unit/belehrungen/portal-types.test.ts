import { describe, expect, test } from "vitest";
import {
  CONFIRMATION_CHECKBOX_LABEL,
  CONFIRMATION_DECLARATION,
  OPTION_FEEDBACK_TEXT,
  SUBMIT_BUTTON_LABEL,
  isPortalStage,
  isQuestionFormat,
  optionLetter,
  nextPortalPath,
  optionFeedbackState,
  type PortalState,
} from "@/lib/belehrungen/portal-types";

const stage = (s: "sicherheit" | "folgebelehrung", passed: boolean) => ({
  stage: s, unlocked: true, available: true, videoStarted: passed, videoEnded: passed, passed, passedAt: null, attemptCount: 0,
});
const state = (sich: boolean, folge: boolean, cycleStatus: PortalState["cycleStatus"] = "in_progress"): PortalState => ({
  firstName: null, cycleStatus, submittedAt: null, canSubmit: sich && folge, stages: [stage("sicherheit", sich), stage("folgebelehrung", folge)],
});

describe("provisional wording", () => {
  test("the declaration, checkbox and button use exactly the agreed texts", () => {
    expect(CONFIRMATION_DECLARATION).toBe(
      "Ich bestätige, dass ich die Sicherheitsbelehrung und die Folgebelehrung zum Infektionsschutz durchgeführt und die dazugehörigen Fragen erfolgreich beantwortet habe.",
    );
    expect(CONFIRMATION_CHECKBOX_LABEL).toBe("Ich bestätige die oben genannten Angaben.");
    expect(SUBMIT_BUTTON_LABEL).toBe("Verbindlich abschließen und absenden");
  });
});

describe("option feedback", () => {
  test("correct options are green whether chosen or missed, wrong chosen options are red", () => {
    expect(optionFeedbackState(true, true)).toBe("correct_selected");
    expect(optionFeedbackState(true, false)).toBe("correct_missed");
    expect(optionFeedbackState(false, true)).toBe("incorrect_selected");
    expect(optionFeedbackState(false, false)).toBe("neutral");
  });

  test("every coloured state has a text alternative", () => {
    expect(OPTION_FEEDBACK_TEXT.correct_selected).toMatch(/Richtig/);
    expect(OPTION_FEEDBACK_TEXT.correct_missed).toMatch(/Richtig/);
    expect(OPTION_FEEDBACK_TEXT.incorrect_selected).toMatch(/Falsch/);
    expect(OPTION_FEEDBACK_TEXT.neutral).toBeNull();
  });
});

describe("resume target", () => {
  test("goes to the first stage that is not passed, then review, then the confirmation", () => {
    expect(nextPortalPath(state(false, false))).toBe("/belehrungen/sicherheit");
    expect(nextPortalPath(state(true, false))).toBe("/belehrungen/folgebelehrung");
    expect(nextPortalPath(state(true, true))).toBe("/belehrungen/pruefen");
    expect(nextPortalPath(state(true, true, "submitted"))).toBe("/belehrungen/abgeschlossen");
  });

  test("only the two known stages are accepted", () => {
    expect(isPortalStage("sicherheit")).toBe(true);
    expect(isPortalStage("folgebelehrung")).toBe(true);
    expect(["review", "", null, 1, "__proto__"].some(isPortalStage)).toBe(false);
  });
});

describe("question formats and option letters", () => {
  test("single-choice options are lettered A, B, C by position", () => {
    expect([1, 2, 3].map(optionLetter)).toEqual(["A", "B", "C"]);
  });

  test("only the two known formats are accepted", () => {
    expect(isQuestionFormat("single_choice_3")).toBe(true);
    expect(isQuestionFormat("legacy_five_multi")).toBe(true);
    expect(isQuestionFormat("multi_5")).toBe(false);
    expect(isQuestionFormat(undefined)).toBe(false);
  });
});
