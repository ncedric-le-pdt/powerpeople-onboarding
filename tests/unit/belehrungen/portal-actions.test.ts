import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { hashMock, gradeMock, eventMock, submitMock, urlsMock, questionsMock } = vi.hoisted(() => ({
  hashMock: vi.fn(), gradeMock: vi.fn(), eventMock: vi.fn(), submitMock: vi.fn(), urlsMock: vi.fn(), questionsMock: vi.fn(),
}));
vi.mock("@/lib/belehrungen/portal-session", () => ({ readPortalSessionHash: hashMock }));
vi.mock("@/lib/belehrungen/portal-service", () => ({
  gradePortalStage: gradeMock, recordPortalVideoEvent: eventMock, submitPortal: submitMock, createPortalVideoUrls: urlsMock, getPortalStageQuestions: questionsMock,
}));

import {
  getStageQuestionsAction,
  getVideoUrlsAction,
  gradeStageAction,
  recordVideoEventAction,
  submitBelehrungenAction,
} from "@/app/belehrungen/actions";

const Q = "11111111-1111-1111-1111-111111111111";
const O = "22222222-2222-2222-2222-222222222222";

beforeEach(() => {
  [hashMock, gradeMock, eventMock, submitMock, urlsMock, questionsMock].forEach((m) => m.mockReset());
  hashMock.mockResolvedValue("a".repeat(64));
});

describe("session handling", () => {
  test("without a session cookie nothing reaches the services", async () => {
    hashMock.mockResolvedValue(null);
    expect(await getVideoUrlsAction("sicherheit")).toEqual({ ok: false, reason: "session" });
    expect(await recordVideoEventAction("sicherheit", "started")).toEqual({ ok: false, reason: "session" });
    expect(await gradeStageAction("sicherheit", { [Q]: [O] })).toEqual({ ok: false, reason: "session" });
    expect(await submitBelehrungenAction(true)).toEqual({ ok: false, reason: "session" });
    for (const m of [gradeMock, eventMock, submitMock, urlsMock]) expect(m).not.toHaveBeenCalled();
  });

  test("a service failure becomes a generic error", async () => {
    gradeMock.mockRejectedValue(new Error("boom with details"));
    expect(await gradeStageAction("sicherheit", { [Q]: [O] })).toEqual({ ok: false, reason: "error" });
  });
});

describe("input validation", () => {
  test("unknown stages and events are rejected before any lookup", async () => {
    expect(await getVideoUrlsAction("admin")).toEqual({ ok: false, reason: "invalid" });
    expect(await recordVideoEventAction("sicherheit", "skip")).toEqual({ ok: false, reason: "invalid" });
    expect(await recordVideoEventAction("sicherheit", "position", -1)).toEqual({ ok: false, reason: "invalid" });
    expect(await recordVideoEventAction("sicherheit", "position", Number.NaN)).toEqual({ ok: false, reason: "invalid" });
    expect(hashMock).not.toHaveBeenCalled();
  });

  test.each([
    ["not an object", "x"],
    ["array", [Q]],
    ["empty", {}],
    ["bad question id", { nope: [O] }],
    ["bad option id", { [Q]: ["nope"] }],
    ["options not an array", { [Q]: O }],
    ["too many options", { [Q]: Array.from({ length: 21 }, () => O) }],
  ])("grading rejects %s", async (_name, answers) => {
    expect(await gradeStageAction("sicherheit", answers)).toEqual({ ok: false, reason: "invalid" });
    expect(gradeMock).not.toHaveBeenCalled();
  });

  test("valid selections are de-duplicated and forwarded unchanged otherwise", async () => {
    gradeMock.mockResolvedValue({ ok: true, data: { passed: true, questions: [] } });
    await gradeStageAction("sicherheit", { [Q]: [O, O] });
    expect(gradeMock).toHaveBeenCalledWith("a".repeat(64), "sicherheit", { [Q]: [O] });
  });
});

describe("final confirmation", () => {
  test.each([false, undefined, "true", 1, null])("%s is not a confirmation", async (value) => {
    expect(await submitBelehrungenAction(value as never)).toEqual({ ok: false, reason: "not_confirmed" });
    expect(submitMock).not.toHaveBeenCalled();
  });

  test("true is forwarded", async () => {
    submitMock.mockResolvedValue({ ok: true, data: { submittedAt: "t", alreadySubmitted: false } });
    expect((await submitBelehrungenAction(true)).ok).toBe(true);
    expect(submitMock).toHaveBeenCalledWith("a".repeat(64), true);
  });
});

describe("getStageQuestionsAction", () => {
  test("needs a session and a known stage before anything is requested", async () => {
    hashMock.mockResolvedValue(null);
    expect(await getStageQuestionsAction("sicherheit")).toEqual({ ok: false, reason: "session" });
    hashMock.mockResolvedValue("a".repeat(64));
    expect(await getStageQuestionsAction("admin")).toEqual({ ok: false, reason: "invalid" });
    expect(questionsMock).not.toHaveBeenCalled();
  });

  test("passes the database decision through, including video_required", async () => {
    questionsMock.mockResolvedValue({ ok: false, reason: "video_required" });
    expect(await getStageQuestionsAction("sicherheit")).toEqual({ ok: false, reason: "video_required" });
    expect(questionsMock).toHaveBeenCalledWith("a".repeat(64), "sicherheit");
    questionsMock.mockRejectedValue(new Error("boom"));
    expect(await getStageQuestionsAction("sicherheit")).toEqual({ ok: false, reason: "error" });
  });
});
