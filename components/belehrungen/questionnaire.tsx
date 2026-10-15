"use client";

import { useState } from "react";
import { Check, X } from "lucide-react";
import { clsx } from "clsx";
import { Button } from "@/components/ui/button";
import {
  OPTION_FEEDBACK_TEXT,
  type ActionResult,
  type GradeResult,
  type OptionFeedbackState,
  type PortalQuestion,
  type QuestionFeedback,
} from "@/lib/belehrungen/portal-types";

type QuestionnaireProps = {
  questions: PortalQuestion[];
  /** True until the initial playback has been reached the end (the server enforces this too). */
  videoRequired: boolean;
  grade: (answers: Record<string, string[]>) => Promise<ActionResult<GradeResult>>;
  onResult?: (result: GradeResult) => void;
  onSessionLost?: () => void;
};

const ROW_STYLE: Record<OptionFeedbackState, string> = {
  correct_selected: "border-green-600 bg-green-100 text-green-950",
  correct_missed: "border-green-600 bg-green-100 text-green-950",
  incorrect_selected: "border-red-600 bg-red-100 text-red-950",
  neutral: "border-brand-border bg-white",
};

const FAILURE_TEXT: Record<string, string> = {
  video_required: "Bitte spiele das Video zuerst bis zum Ende ab.",
  incomplete: "Bitte beantworte alle Fragen.",
  locked: "Dieser Bereich ist noch gesperrt.",
  error: "Das Ergebnis konnte nicht geprüft werden. Bitte versuche es erneut.",
};

/**
 * Five mandatory questions. Selections live only in this component's
 * memory: they are sent to the server for grading and never stored. After
 * an attempt the whole answer rows turn green (correct answers, including
 * correct ones that were missed) or red (wrong answers that were chosen),
 * and every coloured row also carries a text label, so colour is never the
 * only signal. The employee can change answers and submit again.
 */
export function Questionnaire({ questions, videoRequired, grade, onResult, onSessionLost }: QuestionnaireProps) {
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [feedback, setFeedback] = useState<Record<string, QuestionFeedback>>({});
  const [summary, setSummary] = useState<{ passed: boolean; wrong: number[] } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const allAnswered = questions.every((q) => (selected[q.id]?.length ?? 0) > 0);

  const toggle = (questionId: string, optionId: string) => {
    setSelected((current) => {
      const chosen = current[questionId] ?? [];
      return {
        ...current,
        [questionId]: chosen.includes(optionId) ? chosen.filter((id) => id !== optionId) : [...chosen, optionId],
      };
    });
    // A changed answer makes that question's old feedback stale.
    setFeedback((current) => {
      const next = { ...current };
      delete next[questionId];
      return next;
    });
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
      wrong: questions.map((q, i) => (result.data.questions.find((r) => r.questionId === q.id)?.correct ? 0 : i + 1)).filter(Boolean),
    });
    onResult?.(result.data);
  };

  const blocked = videoRequired || !allAnswered || busy;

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
          <fieldset key={question.id} className="flex flex-col gap-2">
            <legend className="text-base font-semibold text-brand-charcoal">
              Frage {index + 1} von {questions.length}: {question.prompt}
            </legend>
            <p className="text-sm text-brand-muted">Wähle alle richtigen Antworten aus. Es können mehrere richtig sein.</p>
            {question.options.map((option) => {
              const state = questionFeedback?.options.find((o) => o.optionId === option.id)?.state;
              const statusText = state ? OPTION_FEEDBACK_TEXT[state] : null;
              const inputId = `${question.id}-${option.id}`;
              return (
                <label
                  key={option.id}
                  htmlFor={inputId}
                  data-feedback={state ?? undefined}
                  className={clsx(
                    "flex cursor-pointer items-start gap-3 rounded-lg border-2 p-3 text-sm sm:text-base",
                    state ? ROW_STYLE[state] : "border-brand-border bg-white hover:border-brand-pink/50",
                  )}
                >
                  <input
                    id={inputId}
                    type="checkbox"
                    className="mt-1 h-5 w-5 shrink-0 accent-brand-pink"
                    checked={(selected[question.id] ?? []).includes(option.id)}
                    onChange={() => toggle(question.id, option.id)}
                  />
                  <span className="flex flex-1 flex-col gap-1">
                    <span>{option.label}</span>
                    {statusText && (
                      <span className="flex items-center gap-1 text-sm font-semibold">
                        {state === "incorrect_selected" ? (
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
                {questionFeedback.correct ? "Diese Frage ist richtig beantwortet." : "Diese Frage ist noch nicht vollständig richtig."}
              </p>
            )}
          </fieldset>
        );
      })}

      <div role="status" aria-live="polite" className="text-sm font-semibold">
        {summary?.passed && (
          <p className="text-green-800">Alle {questions.length} Fragen sind richtig beantwortet. Du hast diese Belehrung bestanden.</p>
        )}
        {summary && !summary.passed && (
          <p className="text-red-800">
            Nicht bestanden. Nicht vollständig richtig: Frage {summary.wrong.join(", ")}. Du kannst deine Antworten
            korrigieren und erneut absenden.
          </p>
        )}
        {failure && <p className="text-red-800">{failure}</p>}
      </div>

      <div className="flex flex-col gap-2">
        <Button type="submit" disabled={blocked} className="w-full sm:w-auto sm:self-start">
          {busy ? "Wird geprüft …" : "Antworten prüfen"}
        </Button>
        {videoRequired && (
          <p className="text-sm text-brand-muted">
            Die Antworten kannst du absenden, sobald das Video einmal bis zum Ende abgespielt wurde.
          </p>
        )}
        {!videoRequired && !allAnswered && (
          <p className="text-sm text-brand-muted">Beantworte alle Fragen, um sie zu prüfen.</p>
        )}
      </div>
    </form>
  );
}
