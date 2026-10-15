// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Questionnaire } from "@/components/belehrungen/questionnaire";
import type { ActionResult, GradeResult, PortalQuestion } from "@/lib/belehrungen/portal-types";

const QUESTIONS: PortalQuestion[] = [
  { id: "q1", position: 1, prompt: "Erste Frage?", options: [
    { id: "a", position: 1, label: "Antwort A" }, { id: "b", position: 2, label: "Antwort B" }, { id: "c", position: 3, label: "Antwort C" } ] },
  { id: "q2", position: 2, prompt: "Zweite Frage?", options: [
    { id: "d", position: 1, label: "Antwort D" }, { id: "e", position: 2, label: "Antwort E" } ] },
];

const FAILED: ActionResult<GradeResult> = {
  ok: true,
  data: {
    passed: false,
    questions: [
      { questionId: "q1", correct: false, options: [
        { optionId: "a", isCorrect: true, selected: true, state: "correct_selected" },
        { optionId: "b", isCorrect: true, selected: false, state: "correct_missed" },
        { optionId: "c", isCorrect: false, selected: true, state: "incorrect_selected" } ] },
      { questionId: "q2", correct: true, options: [
        { optionId: "d", isCorrect: true, selected: true, state: "correct_selected" },
        { optionId: "e", isCorrect: false, selected: false, state: "neutral" } ] },
    ],
  },
};

const row = (label: string) => screen.getByText(label).closest("label")!;
const check = (label: string) => fireEvent.click(screen.getByLabelText(label, { exact: false }));
const submitButton = () => screen.getByRole("button", { name: /Antworten prüfen|Wird geprüft/ });

function renderForm(grade = vi.fn().mockResolvedValue(FAILED), videoRequired = false) {
  render(<Questionnaire questions={QUESTIONS} videoRequired={videoRequired} grade={grade} />);
  return grade;
}

describe("Questionnaire", () => {
  test("every question is a labelled group of checkboxes and nothing is pre-selected", () => {
    renderForm();
    expect(screen.getAllByRole("group")).toHaveLength(2);
    expect(screen.getAllByRole("checkbox")).toHaveLength(5);
    expect(screen.getAllByRole("checkbox").every((box) => !(box as HTMLInputElement).checked)).toBe(true);
    expect(screen.getAllByText(/mehrere richtig sein/)).toHaveLength(2);
  });

  test("cannot be submitted before the video was played to the end, nor with unanswered questions", () => {
    const grade = renderForm(undefined, true);
    check("Antwort A");
    check("Antwort D");
    expect(submitButton()).toBeDisabled();
    expect(screen.getByText(/sobald das Video einmal bis zum Ende abgespielt wurde/)).toBeInTheDocument();
    fireEvent.submit(submitButton().closest("form")!);
    expect(grade).not.toHaveBeenCalled();
  });

  test("needs an answer for every question", () => {
    renderForm();
    check("Antwort A");
    expect(submitButton()).toBeDisabled();
    check("Antwort D");
    expect(submitButton()).toBeEnabled();
  });

  test("sends the selections to the server and colours whole rows green or red, with text for each", async () => {
    const grade = renderForm();
    check("Antwort A");
    check("Antwort C");
    check("Antwort D");
    fireEvent.click(submitButton());

    await waitFor(() => expect(grade).toHaveBeenCalledWith({ q1: ["a", "c"], q2: ["d"] }));
    await waitFor(() => expect(row("Antwort A")).toHaveAttribute("data-feedback", "correct_selected"));

    expect(row("Antwort A").className).toContain("bg-green-100"); // correct, chosen
    expect(row("Antwort B").className).toContain("bg-green-100"); // correct, missed → also green
    expect(row("Antwort C").className).toContain("bg-red-100"); // wrong, chosen → red
    expect(row("Antwort E").className).not.toMatch(/green|red/); // wrong, not chosen → neutral

    // Colour is never the only signal.
    expect(row("Antwort A")).toHaveTextContent("Richtig – diese Antwort hast du ausgewählt.");
    expect(row("Antwort B")).toHaveTextContent("Richtig – diese Antwort hast du nicht ausgewählt.");
    expect(row("Antwort C")).toHaveTextContent("Falsch – diese Antwort hast du ausgewählt.");
    expect(screen.getByRole("status")).toHaveTextContent("Nicht bestanden. Nicht vollständig richtig: Frage 1.");
    expect(screen.getByText("Diese Frage ist richtig beantwortet.")).toBeInTheDocument();
  });

  test("the employee can correct an answer and resubmit; stale feedback of the changed question disappears", async () => {
    const grade = renderForm();
    check("Antwort A");
    check("Antwort C");
    check("Antwort D");
    fireEvent.click(submitButton());
    await waitFor(() => expect(row("Antwort C")).toHaveAttribute("data-feedback", "incorrect_selected"));

    check("Antwort C"); // unselect the wrong one
    expect(row("Antwort C")).not.toHaveAttribute("data-feedback");
    expect(row("Antwort D")).toHaveAttribute("data-feedback"); // other question keeps its feedback
    check("Antwort B");
    grade.mockResolvedValueOnce({ ok: true, data: { passed: true, questions: [] } });
    fireEvent.click(submitButton());
    await waitFor(() => expect(grade).toHaveBeenLastCalledWith({ q1: ["a", "b"], q2: ["d"] }));
    expect(await screen.findByText(/Du hast diese Belehrung bestanden/)).toBeInTheDocument();
  });

  test("server refusals are shown as text; a lost session is reported", async () => {
    const onSessionLost = vi.fn();
    const grade = vi.fn().mockResolvedValue({ ok: false, reason: "video_required" });
    render(<Questionnaire questions={QUESTIONS} videoRequired={false} grade={grade} onSessionLost={onSessionLost} />);
    check("Antwort A");
    check("Antwort D");
    fireEvent.click(submitButton());
    expect(await screen.findByText("Bitte spiele das Video zuerst bis zum Ende ab.")).toBeInTheDocument();

    grade.mockResolvedValue({ ok: false, reason: "session" });
    fireEvent.click(submitButton());
    await waitFor(() => expect(onSessionLost).toHaveBeenCalled());
  });
});
