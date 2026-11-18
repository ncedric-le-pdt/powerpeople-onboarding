// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Questionnaire } from "@/components/belehrungen/questionnaire";
import type { ActionResult, GradeResult, PortalQuestion, QuestionFormat } from "@/lib/belehrungen/portal-types";

const opts = (prefix: string) =>
  ["a", "b", "c"].map((k, i) => ({ id: `${prefix}${k}`, position: i + 1, label: `Antwort ${prefix.toUpperCase()}${k.toUpperCase()}` }));

// Three questions, three options each (A/B/C).
const QUESTIONS: PortalQuestion[] = [
  { id: "q1", position: 1, prompt: "Erste Frage?", options: opts("x") },
  { id: "q2", position: 2, prompt: "Zweite Frage?", options: opts("y") },
  { id: "q3", position: 3, prompt: "Dritte Frage?", options: opts("z") },
];

// The feedback carries only what the employee selected and whether it was right: never the answer key.
const fb = (questionId: string, correct: boolean, selected: string[]) => ({ questionId, correct, selected });

// Q1 wrong (picked A; B would have been right), Q2 and Q3 right.
const FAILED: ActionResult<GradeResult> = {
  ok: true,
  data: { passed: false, questions: [fb("q1", false, ["xa"]), fb("q2", true, ["yc"]), fb("q3", true, ["za"])] },
};
const PASSED: ActionResult<GradeResult> = {
  ok: true,
  data: { passed: true, questions: [fb("q1", true, ["xb"]), fb("q2", true, ["yc"]), fb("q3", true, ["za"])] },
};

const row = (label: string) => screen.getByText(label).closest("label")!;
const pick = (label: string) => fireEvent.click(screen.getByLabelText(label, { exact: false }));
const submitButton = () => screen.getByRole("button", { name: /Antworten prüfen|Wird geprüft/ });
const answerAll = () => {
  pick("Antwort XA");
  pick("Antwort YC");
  pick("Antwort ZA");
};

function renderForm(grade = vi.fn().mockResolvedValue(FAILED), format: QuestionFormat = "single_choice_3") {
  render(<Questionnaire questions={QUESTIONS} format={format} grade={grade} />);
  return grade;
}

describe("Questionnaire (single choice, A/B/C)", () => {
  test("exactly three questions with three lettered radio options each, nothing pre-selected", () => {
    renderForm();
    expect(screen.getAllByRole("group")).toHaveLength(3);
    expect(screen.getAllByRole("radio")).toHaveLength(9);
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.getAllByRole("radio").every((r) => !(r as HTMLInputElement).checked)).toBe(true);
    expect(screen.getAllByText("A)")).toHaveLength(3);
    expect(screen.getAllByText("B)")).toHaveLength(3);
    expect(screen.getAllByText("C)")).toHaveLength(3);
    expect(screen.getAllByText("Wähle genau eine Antwort.")).toHaveLength(3);
  });

  test("choosing another option replaces the previous choice of that question", () => {
    renderForm();
    pick("Antwort XA");
    pick("Antwort XB");
    expect((screen.getByLabelText("Antwort XA", { exact: false }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText("Antwort XB", { exact: false }) as HTMLInputElement).checked).toBe(true);
  });

  test("every question must be answered before the attempt can be sent", () => {
    const grade = renderForm();
    expect(submitButton()).toBeDisabled();
    pick("Antwort XA");
    pick("Antwort YC");
    expect(submitButton()).toBeDisabled();
    fireEvent.submit(submitButton().closest("form")!);
    expect(grade).not.toHaveBeenCalled();
    expect(screen.getByText("Beantworte alle Fragen, um sie zu prüfen.")).toBeInTheDocument();
    pick("Antwort ZA");
    expect(submitButton()).toBeEnabled();
  });

  test("nothing is graded or coloured while the employee chooses and changes answers", async () => {
    const grade = renderForm();
    answerAll();
    pick("Antwort XB");
    pick("Antwort XC");
    pick("Antwort YA");
    await new Promise((r) => setTimeout(r, 20));
    expect(grade).not.toHaveBeenCalled();
    expect(document.querySelectorAll("[data-feedback]")).toHaveLength(0);
    expect(document.body.innerHTML).not.toMatch(/bg-green|bg-red|Richtig|Falsch/);
    expect(screen.queryByRole("status")?.textContent ?? "").toBe("");
  });

  test("after the attempt only the SELECTED answers are coloured: the wrong pick red, the right picks green, whole row with text", async () => {
    const grade = renderForm();
    answerAll();
    fireEvent.click(submitButton());

    await waitFor(() => expect(grade).toHaveBeenCalledWith({ q1: ["xa"], q2: ["yc"], q3: ["za"] }));
    await waitFor(() => expect(row("Antwort XA")).toHaveAttribute("data-feedback", "incorrect"));

    expect(row("Antwort XA").className).toMatch(/bg-red-100/);
    expect(row("Antwort XA").className).toMatch(/text-red-950/);
    expect(row("Antwort YC")).toHaveAttribute("data-feedback", "correct");
    expect(row("Antwort YC").className).toMatch(/bg-green-100/);
    expect(row("Antwort YC").className).toMatch(/text-green-950/);
    expect(row("Antwort ZA")).toHaveAttribute("data-feedback", "correct");

    expect(row("Antwort XA")).toHaveTextContent("Falsch – diese Antwort hast du ausgewählt.");
    expect(row("Antwort YC")).toHaveTextContent("Richtig – diese Antwort hast du ausgewählt.");
    expect(screen.getByRole("status")).toHaveTextContent("Nicht bestanden. Nicht richtig beantwortet: Frage 1.");
    expect(document.querySelectorAll('[data-feedback="correct"]')).toHaveLength(2);
    expect(document.querySelectorAll('[data-feedback="incorrect"]')).toHaveLength(1);
  });

  test("the unselected correct answer of a failed question is NEVER highlighted or disclosed", async () => {
    renderForm();
    answerAll();
    fireEvent.click(submitButton());
    await waitFor(() => expect(row("Antwort XA")).toHaveAttribute("data-feedback", "incorrect"));

    // Q1's right answer is B; the employee picked A.
    const rightButUnselected = row("Antwort XB");
    expect(rightButUnselected).not.toHaveAttribute("data-feedback");
    expect(rightButUnselected.className).not.toMatch(/green|red/);
    expect(rightButUnselected.className).toContain("bg-white");
    expect(rightButUnselected).toHaveTextContent(/^B\)\s*Antwort XB$/);
    expect(rightButUnselected.querySelector("svg")).toBeNull();
    expect(rightButUnselected.getAttribute("aria-label")).toBeNull();
    expect(rightButUnselected.getAttribute("title")).toBeNull();
    // Every unselected option of every question stays neutral and silent.
    for (const label of ["Antwort XB", "Antwort XC", "Antwort YA", "Antwort YB", "Antwort ZB", "Antwort ZC"]) {
      expect(row(label)).not.toHaveAttribute("data-feedback");
      expect(row(label).className).not.toMatch(/green|red/);
    }
    // Nothing on the page talks about a correct answer that was not chosen.
    expect(document.body.textContent).not.toMatch(/nicht ausgewählt|richtige Antwort ist|Lösung|korrekt/i);
    expect(document.body.innerHTML).not.toMatch(/aria-label="[^"]*(richtig|correct)/i);
  });

  test("a failed attempt shows „Erneut versuchen“, locks the answers and hides the check button", async () => {
    renderForm();
    answerAll();
    fireEvent.click(submitButton());
    expect(await screen.findByRole("button", { name: "Erneut versuchen" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Antworten prüfen" })).not.toBeInTheDocument();
    screen.getAllByRole("radio").forEach((r) => expect(r).toBeDisabled());
  });

  test("retrying resets every selection and all feedback, and can be repeated without limit", async () => {
    const grade = renderForm();
    for (let attempt = 1; attempt <= 4; attempt++) {
      answerAll();
      fireEvent.click(submitButton());
      fireEvent.click(await screen.findByRole("button", { name: "Erneut versuchen" }));

      screen.getAllByRole("radio").forEach((r) => {
        expect(r).not.toBeChecked();
        expect(r).toBeEnabled();
      });
      expect(document.querySelectorAll("[data-feedback]")).toHaveLength(0);
      expect(screen.queryByText(/Nicht bestanden/)).not.toBeInTheDocument();
      expect(submitButton()).toBeDisabled();
      expect(grade).toHaveBeenCalledTimes(attempt);
    }
  });

  test("3/3 passes: the three selected answers are green, no retry button, the pass is reported", async () => {
    const onResult = vi.fn();
    const grade = vi.fn().mockResolvedValue(PASSED);
    render(<Questionnaire questions={QUESTIONS} format="single_choice_3" grade={grade} onResult={onResult} />);
    pick("Antwort XB");
    pick("Antwort YC");
    pick("Antwort ZA");
    fireEvent.click(submitButton());
    expect(await screen.findByText(/Alle 3 Fragen sind richtig beantwortet/)).toBeInTheDocument();
    expect(onResult).toHaveBeenCalledWith(PASSED.ok && PASSED.data);
    expect(screen.queryByRole("button", { name: "Erneut versuchen" })).not.toBeInTheDocument();
    expect(document.querySelectorAll('[data-feedback="correct"]')).toHaveLength(3);
    expect(document.querySelectorAll('[data-feedback="incorrect"]')).toHaveLength(0);
  });

  test("server refusals are shown as text and keep the answers; a lost session is reported", async () => {
    const onSessionLost = vi.fn();
    const grade = vi.fn().mockResolvedValue({ ok: false, reason: "video_required" });
    render(<Questionnaire questions={QUESTIONS} format="single_choice_3" grade={grade} onSessionLost={onSessionLost} />);
    answerAll();
    fireEvent.click(submitButton());
    expect(await screen.findByText("Bitte spiele das Video zuerst bis zum Ende ab.")).toBeInTheDocument();
    expect((screen.getByLabelText("Antwort XA", { exact: false }) as HTMLInputElement).checked).toBe(true);

    grade.mockResolvedValue({ ok: false, reason: "session" });
    fireEvent.click(submitButton());
    await waitFor(() => expect(onSessionLost).toHaveBeenCalled());
  });
});

describe("Questionnaire (legacy five-question multi-select history)", () => {
  const LEGACY: PortalQuestion[] = [
    { id: "q1", position: 1, prompt: "Alt?", options: [
      { id: "a", position: 1, label: "Alt A" }, { id: "b", position: 2, label: "Alt B" }, { id: "c", position: 3, label: "Alt C" } ] },
  ];

  test("still renders checkboxes without letters, so a stage pinned to version 1 keeps working", async () => {
    const grade = vi.fn().mockResolvedValue({ ok: true, data: { passed: true, questions: [] } });
    render(<Questionnaire questions={LEGACY} format="legacy_five_multi" grade={grade} />);
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);
    expect(screen.queryByText("A)")).not.toBeInTheDocument();
    expect(screen.getByText(/mehrere richtig sein/)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Alt A", { exact: false }));
    fireEvent.click(screen.getByLabelText("Alt C", { exact: false }));
    fireEvent.click(submitButton());
    await waitFor(() => expect(grade).toHaveBeenCalledWith({ q1: ["a", "c"] }));
  });
});
