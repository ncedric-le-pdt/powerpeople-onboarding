// Client-safe types and constants for the employee Belehrungen portal (B3).
// No server-only imports, so components and tests can use them freely.

export const PORTAL_STAGES = ["sicherheit", "folgebelehrung"] as const;
export type PortalStage = (typeof PORTAL_STAGES)[number];

export const PORTAL_STAGE_LABELS: Record<PortalStage, string> = {
  sicherheit: "Sicherheitsbelehrung",
  folgebelehrung: "Folgebelehrung Infektionsschutz",
};

export const PORTAL_STAGE_PATHS: Record<PortalStage, string> = {
  sicherheit: "/belehrungen/sicherheit",
  folgebelehrung: "/belehrungen/folgebelehrung",
};

export const PORTAL_PATHS = {
  landing: "/belehrungen",
  review: "/belehrungen/pruefen",
  done: "/belehrungen/abgeschlossen",
  invalid: "/belehrungen/ungueltig",
} as const;

export function isPortalStage(value: unknown): value is PortalStage {
  return typeof value === "string" && (PORTAL_STAGES as readonly string[]).includes(value);
}

/**
 * PROVISIONAL final declaration. The legal wording requires PowerPeople
 * approval before live use. The version id is stored with every submission
 * so a later wording change never rewrites what an employee confirmed.
 */
export const CONFIRMATION_TEXT_VERSION = "2026-10-provisional-1";
export const CONFIRMATION_DECLARATION =
  "Ich bestätige, dass ich die Sicherheitsbelehrung und die Folgebelehrung zum Infektionsschutz durchgeführt und die dazugehörigen Fragen erfolgreich beantwortet habe.";
export const CONFIRMATION_CHECKBOX_LABEL = "Ich bestätige die oben genannten Angaben.";
export const SUBMIT_BUTTON_LABEL = "Verbindlich abschließen und absenden";

export type PortalStageProgress = {
  stage: PortalStage;
  unlocked: boolean;
  available: boolean;
  videoStarted: boolean;
  videoEnded: boolean;
  passed: boolean;
  passedAt: string | null;
  attemptCount: number;
};

export type PortalState = {
  firstName: string | null;
  cycleStatus: "pending" | "invited" | "in_progress" | "submitted";
  submittedAt: string | null;
  canSubmit: boolean;
  stages: PortalStageProgress[];
};

/**
 * How a released question set is answered. `single_choice_3` is the current
 * format (three questions, options A/B/C, exactly one correct answer each).
 * `legacy_five_multi` is the version-1 history: five questions where several
 * options can be correct. A stage keeps the format of the set it pinned.
 */
export const QUESTION_FORMATS = ["single_choice_3", "legacy_five_multi"] as const;
export type QuestionFormat = (typeof QUESTION_FORMATS)[number];

export function isQuestionFormat(value: unknown): value is QuestionFormat {
  return typeof value === "string" && (QUESTION_FORMATS as readonly string[]).includes(value);
}

/** Answer letter of a single-choice option by its 1-based position (A, B, C). */
export function optionLetter(position: number): string {
  return String.fromCharCode(64 + position);
}

export type PortalOption = { id: string; position: number; label: string };
export type PortalQuestion = { id: string; position: number; prompt: string; options: PortalOption[] };

export type PortalStageContent = {
  stage: PortalStage;
  durationSeconds: number;
  hasSubtitles: boolean;
  videoStarted: boolean;
  videoEnded: boolean;
  passed: boolean;
  lastPositionSeconds: number;
  attemptCount: number;
  questionFormat: QuestionFormat;
  /** Empty until the database has recorded the end of playback. */
  questions: PortalQuestion[];
};

/** The questions of a stage whose playback has been recorded as ended. */
export type StageQuestions = { questionFormat: QuestionFormat; questions: PortalQuestion[] };

/**
 * Feedback after an attempt. It describes only what the employee selected:
 * whether the selection of a question was correct, and the overall result.
 * The right answer of a wrongly answered question is never part of it.
 */
export type QuestionFeedback = {
  questionId: string;
  /** The submitted selection of this question was correct. */
  correct: boolean;
  /** The option ids the employee submitted for this question. */
  selected: string[];
};

export type GradeResult = { passed: boolean; questions: QuestionFeedback[] };

/** Row state of an option after an attempt: only a selected option is ever coloured. */
export type OptionFeedbackState = "correct" | "incorrect" | "neutral";

export function optionFeedbackState(questionCorrect: boolean, selected: boolean): OptionFeedbackState {
  if (!selected) return "neutral";
  return questionCorrect ? "correct" : "incorrect";
}

/** Text that accompanies the colour so feedback never relies on colour alone (selected rows only). */
export const OPTION_FEEDBACK_TEXT: Record<OptionFeedbackState, string | null> = {
  correct: "Richtig – diese Antwort hast du ausgewählt.",
  incorrect: "Falsch – diese Antwort hast du ausgewählt.",
  neutral: null,
};

export type PortalFailureReason =
  | "session"
  | "locked"
  | "video_required"
  | "playback_incomplete"
  | "incomplete"
  | "not_confirmed"
  | "invalid"
  | "unavailable"
  | "submitted"
  | "error";

export type ActionResult<T> = { ok: true; data: T } | { ok: false; reason: PortalFailureReason };

/** Where the "Fortsetzen" button should lead: the first stage that is not yet passed. */
export function nextPortalPath(state: PortalState): string {
  if (state.cycleStatus === "submitted") return PORTAL_PATHS.done;
  const open = state.stages.find((s) => !s.passed);
  if (!open) return PORTAL_PATHS.review;
  return PORTAL_STAGE_PATHS[open.stage];
}
