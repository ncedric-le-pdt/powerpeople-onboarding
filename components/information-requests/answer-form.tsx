"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { INFORMATION_REQUEST_ANSWER_MAX_LENGTH } from "@/lib/information-requests/config";
import type { InformationRequestSubmitResult } from "@/lib/information-requests/public-service";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";

type AnswerFormProps = {
  token: string;
  action: (token: string, answer: string) => Promise<InformationRequestSubmitResult>;
};

type FormState =
  | { phase: "editing"; error: string | null }
  | { phase: "submitting" }
  | { phase: "done"; answeredAt: string; repeated: boolean }
  | { phase: "closed"; message: string };

const FIELD_ERRORS: Partial<Record<InformationRequestSubmitResult["outcome"], string>> = {
  empty: "Bitte geben Sie eine Antwort ein.",
  too_long: `Die Antwort darf höchstens ${INFORMATION_REQUEST_ANSWER_MAX_LENGTH} Zeichen lang sein.`,
  error: "Ihre Antwort konnte nicht gespeichert werden. Bitte versuchen Sie es erneut — Ihr Text bleibt erhalten.",
};

/**
 * One answer per link. The textarea keeps its text on any failure, the
 * submit button is disabled while a request is running (no double submit),
 * and a repeated submit that reaches the server is reported as already
 * answered without changing the stored answer.
 */
export function InformationRequestAnswerForm({ token, action }: AnswerFormProps) {
  const [answer, setAnswer] = useState("");
  const [state, setState] = useState<FormState>({ phase: "editing", error: null });

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (state.phase === "submitting") return;
    if (answer.trim() === "") {
      setState({ phase: "editing", error: FIELD_ERRORS.empty ?? null });
      return;
    }
    setState({ phase: "submitting" });

    let result: InformationRequestSubmitResult;
    try {
      result = await action(token, answer);
    } catch {
      result = { outcome: "error" };
    }

    if (result.outcome === "submitted" || result.outcome === "already_answered") {
      setState({ phase: "done", answeredAt: result.answeredAt, repeated: result.outcome === "already_answered" });
      return;
    }
    if (result.outcome === "expired") {
      setState({ phase: "closed", message: "Dieser Link ist abgelaufen. Bitte wenden Sie sich an PowerPeople." });
      return;
    }
    if (result.outcome === "invalid") {
      setState({ phase: "closed", message: "Dieser Link ist nicht mehr gültig. Bitte wenden Sie sich an PowerPeople." });
      return;
    }
    setState({ phase: "editing", error: FIELD_ERRORS[result.outcome] ?? FIELD_ERRORS.error ?? null });
  }

  if (state.phase === "done") {
    return (
      <div role="status" className="rounded-lg bg-green-50 p-4 text-sm text-green-800">
        <p className="font-medium">{state.repeated ? "Antwort bereits übermittelt" : "Vielen Dank, Ihre Antwort wurde übermittelt."}</p>
        <p className="mt-1">Eingegangen am {formatGermanDateTime(state.answeredAt)}.</p>
      </div>
    );
  }

  if (state.phase === "closed") {
    return (
      <p role="alert" className="rounded-lg bg-red-50 p-4 text-sm text-red-800">
        {state.message}
      </p>
    );
  }

  const submitting = state.phase === "submitting";
  const error = state.phase === "editing" ? state.error : null;

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-3" noValidate>
      <label htmlFor="information-request-answer" className="text-sm font-medium text-brand-charcoal">
        Ihre Antwort
        <span className="text-red-600" aria-hidden="true">
          {" "}
          *
        </span>
      </label>
      <textarea
        id="information-request-answer"
        name="answer"
        rows={8}
        required
        maxLength={INFORMATION_REQUEST_ANSWER_MAX_LENGTH}
        value={answer}
        onChange={(event) => setAnswer(event.target.value)}
        disabled={submitting}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? "information-request-answer-error" : undefined}
        className="w-full rounded-lg border border-brand-border px-4 py-2.5 text-base text-brand-charcoal outline-none transition focus:border-brand-pink focus:ring-2 focus:ring-brand-pink/30 disabled:cursor-not-allowed disabled:opacity-60"
      />
      <div className="flex justify-between text-xs text-brand-muted">
        <span>Diese Antwort kann nur einmal abgeschickt werden.</span>
        <span>
          {answer.length} / {INFORMATION_REQUEST_ANSWER_MAX_LENGTH}
        </span>
      </div>
      {error && (
        <p id="information-request-answer-error" role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
      <Button type="submit" disabled={submitting} className="w-full sm:w-auto sm:self-end">
        {submitting ? "Wird gesendet…" : "Antwort senden"}
      </Button>
    </form>
  );
}
