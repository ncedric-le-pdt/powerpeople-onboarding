// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { PortalQuestion, PortalStageContent } from "@/lib/belehrungen/portal-types";

const { questionsMock, eventMock, gradeMock, pushMock } = vi.hoisted(() => ({
  questionsMock: vi.fn(),
  eventMock: vi.fn(),
  gradeMock: vi.fn(),
  pushMock: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: pushMock }) }));
vi.mock("@/app/belehrungen/actions", () => ({
  getStageQuestionsAction: questionsMock,
  recordVideoEventAction: eventMock,
  gradeStageAction: gradeMock,
  getVideoUrlsAction: vi.fn(),
}));
// The real player needs a decodable video; the stage only cares about the facts it reports.
vi.mock("@/components/belehrungen/video-player", () => ({
  VideoPlayer: (props: { onStarted: (position: number) => void; onEnded: (position: number) => void }) => (
    <div>
      <button onClick={() => props.onStarted(0)}>sim-start</button>
      <button onClick={() => props.onEnded(540)}>sim-end</button>
    </div>
  ),
}));

import { TrainingStage } from "@/components/belehrungen/training-stage";

const QUESTIONS: PortalQuestion[] = [1, 2, 3].map((n) => ({
  id: `q${n}`,
  position: n,
  prompt: `Frage-Text ${n}`,
  options: ["a", "b", "c"].map((k, i) => ({ id: `q${n}${k}`, position: i + 1, label: `Option ${n}${k}` })),
}));

const content = (over: Partial<PortalStageContent> = {}): PortalStageContent => ({
  stage: "sicherheit",
  durationSeconds: 540,
  hasSubtitles: false,
  videoStarted: false,
  videoEnded: false,
  passed: false,
  lastPositionSeconds: 0,
  attemptCount: 0,
  questionFormat: "single_choice_3",
  questions: [],
  ...over,
});

const show = (c: PortalStageContent) =>
  render(<TrainingStage content={c} nextHref="/belehrungen/folgebelehrung" nextLabel="Weiter zur Folgebelehrung" />);

beforeEach(() => {
  [questionsMock, eventMock, gradeMock, pushMock].forEach((m) => m.mockReset());
  eventMock.mockResolvedValue({ ok: true, data: null });
});

describe("TrainingStage: the questions wait for verified playback", () => {
  test("before the end of playback the page holds no question, no option and no form", () => {
    show(content());
    expect(screen.getByText("1. Video ansehen")).toBeInTheDocument();
    expect(screen.queryByText("2. Fragen beantworten")).not.toBeInTheDocument();
    expect(screen.queryByText(/Frage-Text/)).not.toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Antworten prüfen" })).not.toBeInTheDocument();
    expect(screen.getByText(/Die Fragen erscheinen, sobald das Video/)).toBeInTheDocument();
    expect(questionsMock).not.toHaveBeenCalled();
  });

  test("the questions are requested only after the server accepted the end, then shown below the video", async () => {
    questionsMock.mockResolvedValue({ ok: true, data: { questionFormat: "single_choice_3", questions: QUESTIONS } });
    show(content());
    fireEvent.click(screen.getByText("sim-end"));

    expect(await screen.findByText("2. Fragen beantworten")).toBeInTheDocument();
    expect(eventMock.mock.calls.map((c) => c[1])).toEqual(["started", "ended"]);
    expect(questionsMock).toHaveBeenCalledWith("sicherheit");
    expect(eventMock.mock.invocationCallOrder[1]).toBeLessThan(questionsMock.mock.invocationCallOrder[0]);
    expect(screen.getAllByText(/Frage-Text/)).toHaveLength(3);
    expect(screen.getAllByRole("radio")).toHaveLength(9);

    const video = screen.getByText("1. Video ansehen");
    const questions = screen.getByText("2. Fragen beantworten");
    expect(video.compareDocumentPosition(questions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test("the end is reported together with the player's position, for the server's progress check", async () => {
    questionsMock.mockResolvedValue({ ok: true, data: { questionFormat: "single_choice_3", questions: QUESTIONS } });
    show(content());
    fireEvent.click(screen.getByText("sim-end"));
    await screen.findByText("2. Fragen beantworten");
    expect(eventMock).toHaveBeenCalledWith("sicherheit", "started", 0);
    expect(eventMock).toHaveBeenCalledWith("sicherheit", "ended", 540);
  });

  test("an end the server rejects as incomplete playback (e.g. after seeking to the end) reveals nothing and explains why", async () => {
    eventMock.mockImplementation(async (_stage: string, event: string) =>
      event === "ended" ? { ok: false, reason: "playback_incomplete" } : { ok: true, data: null },
    );
    show(content());
    fireEvent.click(screen.getByText("sim-end"));
    expect(await screen.findByRole("alert")).toHaveTextContent("noch nicht vollständig angesehen");
    expect(screen.getByRole("alert")).toHaveTextContent("Vorspulen zählt nicht");
    expect(questionsMock).not.toHaveBeenCalled();
    expect(screen.queryByText("2. Fragen beantworten")).not.toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.queryByText(/Frage-Text/)).not.toBeInTheDocument();
  });

  test("if the server does not accept the end, nothing is revealed and the questions are never requested", async () => {
    eventMock.mockImplementation(async (_stage: string, event: string) =>
      event === "ended" ? { ok: false, reason: "invalid" } : { ok: true, data: null },
    );
    show(content());
    fireEvent.click(screen.getByText("sim-end"));
    await waitFor(() => expect(eventMock).toHaveBeenCalledTimes(2));
    expect(questionsMock).not.toHaveBeenCalled();
    expect(screen.queryByText("2. Fragen beantworten")).not.toBeInTheDocument();
  });

  test("a refused question request ('video_required') keeps the questions hidden and offers a reload", async () => {
    questionsMock.mockResolvedValueOnce({ ok: false, reason: "video_required" });
    show(content());
    fireEvent.click(screen.getByText("sim-end"));
    expect(await screen.findByText("Die Fragen konnten nicht geladen werden.")).toBeInTheDocument();
    expect(screen.queryByText(/Frage-Text/)).not.toBeInTheDocument();

    questionsMock.mockResolvedValueOnce({ ok: true, data: { questionFormat: "single_choice_3", questions: QUESTIONS } });
    fireEvent.click(screen.getByRole("button", { name: "Fragen erneut laden" }));
    expect(await screen.findAllByText(/Frage-Text/)).toHaveLength(3);
  });

  test("a lost session while loading the questions sends the employee to the neutral page", async () => {
    questionsMock.mockResolvedValue({ ok: false, reason: "session" });
    show(content());
    fireEvent.click(screen.getByText("sim-end"));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/belehrungen/ungueltig?grund=sitzung"));
  });

  test("a reload after the end shows the questions the server delivered with the stage", () => {
    show(content({ videoStarted: true, videoEnded: true, questions: QUESTIONS }));
    expect(screen.getAllByText(/Frage-Text/)).toHaveLength(3);
    expect(questionsMock).not.toHaveBeenCalled();
  });

  test("a passed stage shows the way on instead of the questions", () => {
    show(content({ videoStarted: true, videoEnded: true, passed: true, questions: QUESTIONS }));
    expect(screen.queryByText(/Frage-Text/)).not.toBeInTheDocument();
    expect(screen.getByText(/Sicherheitsbelehrung bestanden/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Weiter zur Folgebelehrung" })).toHaveAttribute("href", "/belehrungen/folgebelehrung");
  });

  test("passing in this visit reveals the way on; the answers are graded by the server action", async () => {
    questionsMock.mockResolvedValue({ ok: true, data: { questionFormat: "single_choice_3", questions: QUESTIONS } });
    gradeMock.mockResolvedValue({ ok: true, data: { passed: true, questions: [] } });
    show(content());
    fireEvent.click(screen.getByText("sim-end"));
    await screen.findByText("2. Fragen beantworten");
    for (const label of ["Option 1b", "Option 2c", "Option 3a"]) fireEvent.click(screen.getByLabelText(label, { exact: false }));
    fireEvent.click(screen.getByRole("button", { name: "Antworten prüfen" }));
    await waitFor(() => expect(gradeMock).toHaveBeenCalledWith("sicherheit", { q1: ["q1b"], q2: ["q2c"], q3: ["q3a"] }));
    expect(await screen.findByRole("link", { name: "Weiter zur Folgebelehrung" })).toBeInTheDocument();
  });
});
