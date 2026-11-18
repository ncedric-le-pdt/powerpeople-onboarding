"use client";

import { useState } from "react";
import { Check, X } from "lucide-react";
import { clsx } from "clsx";
import { Button } from "@/components/ui/button";
import {
  OPTION_FEEDBACK_TEXT,
  optionFeedbackState,
  optionLetter,
  type ActionResult,
  type GradeResult,
  type OptionFeedbackState,
  type PortalQuestion,
  type QuestionFeedback,
  type QuestionFormat,
} from "@/lib/belehrungen/portal-types";

type QuestionnaireProps = {
  questions: PortalQuestion[];
  /** `single_choice_3`: one answer (A/B/C) per question. `legacy_five_multi`: several answers can be right. */
  format: QuestionFormat;
  grade: (answers: Record<string, string[]>) => Promise<ActionResult<GradeResult>>;
  onResult?: (result: GradeResult) => void;
  onSessionLost?: () => void;
};

const ROW_STYLE: Record<OptionFeedbackState, string> = {
  correct: "border-green-600 bg-green-100 text-green-950",
  incorrect: "border-red-600 bg-red-100 text-red-950",
  neutral: "border-brand-border bg-white",
};

const FAILURE_TEXT: Record<string, string> = {
  video_required: "Bitte spiele das Video zuerst bis zum Ende ab.",
  incomplete: "Bitte beantworte alle Fragen.",
  locked: "Dieser Bereich ist noch gesperrt.",
  error: "Das Ergebnis konnte nicht geprüft werden. Bitte versuche es erneut.",
};

/**
 * The questionnaire of one stage. It is only mounted after the database has
 * recorded the end of playback and has handed out the questions; nothing here
 * decides that. Every question must be answered before the attempt can be
 * sent. Selections live only in this component's memory: they are sent to
 * the server for grading and never stored.
 *
 * Nothing is coloured while the employee chooses: selecting an option sends
 * nothing and shows nothing. After an attempt the inputs are locked and the
 * whole row of each SELECTED answer turns green (that question was right) or
 * red (it was wrong), with a text label so colour is never the only signal.
 * Unselected options always stay neutral, including the right answer of a
 * wrongly answered question: the browser never receives the answer key. A
 * failed attempt offers "Erneut versuchen", which clears all selections and
 * all feedback; retries are unlimited and never require replaying the video.
 */
export function Questionnaire({ questions, format, grade, onResult, onSessionLost }: QuestionnaireProps) {
  const single = format === "single_choice_3";
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [feedback, setFeedback] = useState<Record<string, QuestionFeedback>>({});
  const [summary, setSummary] = useState<{ passed: boolean; wrong: number[] } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const allAnswered = questions.every((q) => (selected[q.id]?.length ?? 0) > 0);
  const graded = summary !== null;

  const choose = (questionId: string, optionId: string) => {
    if (graded) return;
    setSelected((current) => {
      if (single) return { ...current, [questionId]: [optionId] };
      const chosen = current[questionId] ?? [];
      return {
        ...current,
        [questionId]: chosen.includes(optionId) ? chosen.filter((id) => id !== optionId) : [...chosen, optionId],
      };
    });
    setFailure(null);
  };

  const retry = () => {
    setSelected({});
    setFeedback({});
    setSummary(null);
    setFailure(null);
  };

  const submit = async () => {
    setBusy(true);
    setFailure(null);
    const result = await grade(selected);
    setBusy(false);

    if (!result.ok) {
      if (result.reason === "session") onSessionLost?.();
      setFailure(FAILURE_TEXT[result.reason] ?? FAILURE_TEXT.error);
      return;
    }

    setFeedback(Object.fromEntries(result.data.questions.map((q) => [q.questionId, q])));
    setSummary({
      passed: result.data.passed,
      wrong: questions
        .map((q, i) => (result.data.questions.find((r) => r.questionId === q.id)?.correct ? 0 : i + 1))
        .filter(Boolean),
    });
    onResult?.(result.data);
  };

  const blocked = !allAnswered || busy || graded;

  return (
    <form
      className="flex flex-col gap-6"
      onSubmit={(event) => {
        event.preventDefault();
        if (!blocked) void submit();
      }}
    >
      {questions.map((question, index) => {
        const questionFeedback = feedback[question.id];
        return (
          <fieldset key={question.id} className="flex flex-col gap-2" disabled={graded}>
            <legend className="text-base font-semibold text-brand-charcoal">
              Frage {index + 1} von {questions.length}: {question.prompt}
            </legend>
            <p className="text-sm text-brand-muted">
              {single
                ? "Wähle genau eine Antwort."
                : "Wähle alle richtigen Antworten aus. Es können mehrere richtig sein."}
            </p>
            {question.options.map((option) => {
              const state = questionFeedback
                ? optionFeedbackState(questionFeedback.correct, questionFeedback.selected.includes(option.id))
                : undefined;
              const statusText = state ? OPTION_FEEDBACK_TEXT[state] : null;
              const inputId = `${question.id}-${option.id}`;
              return (
                <label
                  key={option.id}
                  htmlFor={inputId}
                  data-feedback={state === "correct" || state === "incorrect" ? state : undefined}
                  className={clsx(
                    "flex items-start gap-3 rounded-lg border-2 p-3 text-sm sm:text-base",
                    graded ? "cursor-default" : "cursor-pointer",
                    state ? ROW_STYLE[state] : "border-brand-border bg-white hover:border-brand-pink/50",
                  )}
                >
                  <input
                    id={inputId}
                    type={single ? "radio" : "checkbox"}
                    name={question.id}
                    className="mt-1 h-5 w-5 shrink-0 accent-brand-pink"
                    checked={(selected[question.id] ?? []).includes(option.id)}
                    onChange={() => choose(question.id, option.id)}
                  />
                  <span className="flex flex-1 flex-col gap-1">
                    <span className="flex items-start gap-2">
                      {single && <span className="font-semibold">{optionLetter(option.position)})</span>}
                      <span>{option.label}</span>
                    </span>
                    {statusText && (
                      <span className="flex items-center gap-1 text-sm font-semibold">
                        {state === "incorrect" ? (
                          <X aria-hidden="true" className="h-4 w-4" />
                        ) : (
                          <Check aria-hidden="true" className="h-4 w-4" />
                        )}
                        {statusText}
                      </span>
                    )}
                  </span>
                </label>
              );
            })}
            {questionFeedback && (
              <p className="text-sm font-semibold text-brand-charcoal">
                {questionFeedback.correct
                  ? "Diese Frage ist richtig beantwortet."
                  : "Diese Frage ist nicht richtig beantwortet."}
              </p>
            )}
          </fieldset>
        );
      })}

      <div role="status" aria-live="polite" className="text-sm font-semibold">
        {summary?.passed && (
          <p className="text-green-800">
            Alle {questions.length} Fragen sind richtig beantwortet. Du hast diese Belehrung bestanden.
          </p>
        )}
        {summary && !summary.passed && (
          <p className="text-red-800">
            Nicht bestanden. Nicht richtig beantwortet: Frage {summary.wrong.join(", ")}. Alle {questions.length} Fragen
            müssen richtig sein. Du kannst es beliebig oft erneut versuchen.
          </p>
        )}
        {failure && <p className="text-red-800">{failure}</p>}
      </div>

      <div className="flex flex-col gap-2">
        {summary && !summary.passed ? (
          <Button type="button" onClick={retry} className="w-full sm:w-auto sm:self-start">
            Erneut versuchen
          </Button>
        ) : (
          !summary && (
            <>
              <Button type="submit" disabled={blocked} className="w-full sm:w-auto sm:self-start">
                {busy ? "Wird geprüft …" : "Antworten prüfen"}
              </Button>
              {!allAnswered && (
                <p className="text-sm text-brand-muted">Beantworte alle Fragen, um sie zu prüfen.</p>
              )}
            </>
          )
        )}
      </div>
    </form>
  );
}
