// Validation of a reviewed questionnaire content file
// (content/belehrungen/question-sets/<training>.v<version>.json). Shared by the
// release script and the tests. The database enforces the same rules again
// (belehrung_release_question_set and the release guard trigger); this check
// exists so a mistake is caught before anything is sent.
//
// Format `single_choice_3`: exactly three questions, each with exactly three
// options (shown as A/B/C in the order given) and exactly one correct option.

export const TRAININGS = ["sicherheit", "folgebelehrung"];
export const SINGLE_CHOICE_3 = "single_choice_3";

/** @returns {string[]} human-readable problems; empty when the file is valid */
export function validateQuestionSetContent(doc) {
  const errors = [];
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return ["the file must contain a JSON object"];

  if (!TRAININGS.includes(doc.training)) errors.push(`training must be one of ${TRAININGS.join(", ")}`);
  if (!Number.isInteger(doc.version) || doc.version < 1) errors.push("version must be an integer >= 1");
  if (doc.format !== SINGLE_CHOICE_3) errors.push(`format must be "${SINGLE_CHOICE_3}"`);

  const questions = doc.questions;
  if (!Array.isArray(questions) || questions.length !== 3) {
    errors.push("exactly three questions are required");
    return errors;
  }

  questions.forEach((question, qi) => {
    const where = `question ${qi + 1}`;
    if (typeof question?.prompt !== "string" || question.prompt.trim() === "") errors.push(`${where}: prompt is required`);
    const options = question?.options;
    if (!Array.isArray(options) || options.length !== 3) {
      errors.push(`${where}: exactly three options (A, B, C) are required`);
      return;
    }
    options.forEach((option, oi) => {
      if (typeof option?.label !== "string" || option.label.trim() === "") {
        errors.push(`${where}, option ${"ABC"[oi]}: label is required`);
      }
      if (typeof option?.correct !== "boolean") errors.push(`${where}, option ${"ABC"[oi]}: correct must be true or false`);
    });
    const correct = options.filter((option) => option?.correct === true).length;
    if (correct !== 1) errors.push(`${where}: exactly one option must be correct (found ${correct})`);
    const labels = options.map((option) => String(option?.label ?? "").trim());
    if (new Set(labels).size !== labels.length) errors.push(`${where}: the options must differ`);
  });

  return errors;
}

/** The letter of the correct option per question, e.g. ["B", "C", "A"]. */
export function correctLetters(doc) {
  return doc.questions.map((question) => "ABC"[question.options.findIndex((option) => option.correct === true)]);
}
