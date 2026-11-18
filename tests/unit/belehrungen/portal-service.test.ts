import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { rpcMock, signMock } = vi.hoisted(() => ({ rpcMock: vi.fn(), signMock: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock, storage: { from: () => ({ createSignedUrl: signMock }) } }),
}));

import {
  createPortalVideoUrls,
  getPortalState,
  getPortalStageQuestions,
  gradePortalStage,
  openPortalSession,
  openPortalStage,
  recordPortalVideoEvent,
  submitPortal,
} from "@/lib/belehrungen/portal-service";
import { CONFIRMATION_TEXT_VERSION } from "@/lib/belehrungen/portal-types";

beforeEach(() => {
  rpcMock.mockReset();
  signMock.mockReset();
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://files.example.invalid";
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("openPortalSession", () => {
  test("hashes the token and the new session id before they leave the process", async () => {
    rpcMock.mockResolvedValue({ data: [{ outcome: "created", expires_at: "2099-01-01T00:00:00Z" }], error: null });
    const result = await openPortalSession("RAW-TOKEN");
    expect(result.outcome).toBe("created");
    const args = rpcMock.mock.calls[0][1];
    expect(args.p_token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(args.p_session_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(args)).not.toContain("RAW-TOKEN");
    if (result.outcome === "created") expect(JSON.stringify(args)).not.toContain(result.sessionId);
  });

  test("expired and invalid links return neutral outcomes; absurd tokens never reach the database", async () => {
    rpcMock.mockResolvedValue({ data: [{ outcome: "expired", expires_at: null }], error: null });
    await expect(openPortalSession("t")).resolves.toEqual({ outcome: "expired" });
    rpcMock.mockResolvedValue({ data: [{ outcome: "invalid", expires_at: null }], error: null });
    await expect(openPortalSession("t")).resolves.toEqual({ outcome: "invalid" });
    rpcMock.mockClear();
    await expect(openPortalSession("x".repeat(201))).resolves.toEqual({ outcome: "invalid" });
    await expect(openPortalSession("")).resolves.toEqual({ outcome: "invalid" });
    expect(rpcMock).not.toHaveBeenCalled();
  });
});

describe("getPortalState", () => {
  test("an invalid session is null, a database failure is an error (not 'invalid')", async () => {
    rpcMock.mockResolvedValue({ data: { outcome: "invalid_session" }, error: null });
    await expect(getPortalState("h")).resolves.toBeNull();
    rpcMock.mockResolvedValue({ data: null, error: { code: "XX000" } });
    await expect(getPortalState("h")).rejects.toThrow();
  });
});

describe("gradePortalStage", () => {
  const graded = {
    outcome: "graded",
    passed: false,
    questions: [
      { question_id: "q1", correct: false, selected: ["c"] },
      { question_id: "q2", correct: true, selected: ["x"] },
    ],
  };

  test("returns only the correctness of each submitted selection and the overall result", async () => {
    rpcMock.mockResolvedValue({ data: graded, error: null });
    const result = await gradePortalStage("h", "sicherheit", { q1: ["c"], q2: ["x"] });
    expect(result).toEqual({
      ok: true,
      data: {
        passed: false,
        questions: [
          { questionId: "q1", correct: false, selected: ["c"] },
          { questionId: "q2", correct: true, selected: ["x"] },
        ],
      },
    });
  });

  test("anything beyond that whitelist is dropped before it can reach the browser", async () => {
    rpcMock.mockResolvedValue({
      data: {
        outcome: "graded",
        passed: false,
        answer_key: ["b"],
        questions: [{ question_id: "q1", correct: false, selected: ["c"], correct_option_id: "b", is_correct: true,
          options: [{ option_id: "b", is_correct: true }] }],
      },
      error: null,
    });
    const result = await gradePortalStage("h", "sicherheit", { q1: ["c"] });
    const text = JSON.stringify(result);
    expect(text).not.toMatch(/answer_key|correct_option_id|is_correct|options|"b"/);
    expect(result.ok && Object.keys(result.data.questions[0]).sort()).toEqual(["correct", "questionId", "selected"]);
  });

  test("closed failure reasons, and the selections are never logged", async () => {
    rpcMock.mockResolvedValue({ data: { outcome: "video_required" }, error: null });
    await expect(gradePortalStage("h", "sicherheit", { q1: ["SECRET-OPTION"] })).resolves.toEqual({ ok: false, reason: "video_required" });
    rpcMock.mockResolvedValue({ data: { outcome: "locked" }, error: null });
    await expect(gradePortalStage("h", "folgebelehrung", {})).resolves.toEqual({ ok: false, reason: "locked" });

    rpcMock.mockResolvedValue({ data: null, error: { code: "XX000", message: "SECRET-OPTION" } });
    await expect(gradePortalStage("h", "sicherheit", { q1: ["SECRET-OPTION"] })).rejects.toThrow();
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("SECRET-OPTION");
  });
});

describe("createPortalVideoUrls", () => {
  test("signs a short-lived URL on the public origin only after the database authorizes the stage", async () => {
    rpcMock.mockResolvedValue({ data: { outcome: "locked" }, error: null });
    await expect(createPortalVideoUrls("h", "folgebelehrung")).resolves.toEqual({ ok: false, reason: "locked" });
    expect(signMock).not.toHaveBeenCalled();

    rpcMock.mockResolvedValue({ data: { outcome: "ok", storage_path: "sicherheit/x.mp4", subtitle_path: "sicherheit/x.vtt" }, error: null });
    signMock.mockResolvedValue({ data: { signedUrl: "http://127.0.0.1:8000/storage/v1/object/sign/belehrung-videos/p?token=T" }, error: null });
    const result = await createPortalVideoUrls("h", "sicherheit");
    expect(result.ok && result.data.videoUrl).toBe("https://files.example.invalid/storage/v1/object/sign/belehrung-videos/p?token=T");
    expect(result.ok && result.data.subtitleUrl).not.toBeNull();
    expect(signMock).toHaveBeenCalledWith("sicherheit/x.mp4", 3600);
  });
});

describe("submitPortal", () => {
  test("sends the confirmation, its wording version and the exact declaration; an existing submission is not an error", async () => {
    rpcMock.mockResolvedValue({ data: { outcome: "already_submitted", submitted_at: "2026-10-15T10:00:00Z" }, error: null });
    await expect(submitPortal("h", true)).resolves.toEqual({
      ok: true,
      data: { submittedAt: "2026-10-15T10:00:00Z", alreadySubmitted: true },
    });
    const args = rpcMock.mock.calls[0][1];
    expect(args).toMatchObject({ p_confirmed: true, p_confirmation_text_version: CONFIRMATION_TEXT_VERSION });
    expect(args.p_confirmation_text).toContain("Ich bestätige die oben genannten Angaben.");
  });
});

describe("questions are requested only through the database", () => {
  const question = {
    id: "q1", position: 1, prompt: "Frage?",
    options: [{ id: "o1", position: 1, label: "A" }, { id: "o2", position: 2, label: "B" }, { id: "o3", position: 3, label: "C" }],
  };

  test("openPortalStage returns the format and an empty list before the end of playback", async () => {
    rpcMock.mockResolvedValue({
      data: { outcome: "ok", duration_seconds: 540, has_subtitles: false, video_started: true, video_ended: false, passed: false,
        last_position_seconds: 3, attempt_count: 0, question_format: "single_choice_3", questions: [] },
      error: null,
    });
    const result = await openPortalStage("h", "sicherheit");
    expect(result.ok && result.content).toMatchObject({ videoEnded: false, questionFormat: "single_choice_3", questions: [] });
  });

  test("an unknown or missing format falls back to the legacy multi-select behaviour", async () => {
    rpcMock.mockResolvedValue({
      data: { outcome: "ok", duration_seconds: 1, video_ended: true, question_format: "weird", questions: [question] },
      error: null,
    });
    const result = await openPortalStage("h", "sicherheit");
    expect(result.ok && result.content.questionFormat).toBe("legacy_five_multi");
  });

  test("getPortalStageQuestions maps the questions and passes only the session hash and the stage", async () => {
    rpcMock.mockResolvedValue({ data: { outcome: "ok", question_format: "single_choice_3", questions: [question] }, error: null });
    const result = await getPortalStageQuestions("h", "folgebelehrung");
    expect(rpcMock).toHaveBeenCalledWith("belehrung_portal_get_questions", { p_session_hash: "h", p_stage: "folgebelehrung" });
    expect(result).toEqual({ ok: true, data: { questionFormat: "single_choice_3", questions: [question] } });
  });

  test("before the end of playback the database refusal becomes video_required", async () => {
    rpcMock.mockResolvedValue({ data: { outcome: "video_required" }, error: null });
    await expect(getPortalStageQuestions("h", "sicherheit")).resolves.toEqual({ ok: false, reason: "video_required" });
    rpcMock.mockResolvedValue({ data: { outcome: "locked" }, error: null });
    await expect(getPortalStageQuestions("h", "folgebelehrung")).resolves.toEqual({ ok: false, reason: "locked" });
  });
});

describe("recordPortalVideoEvent", () => {
  test("passes the position of the player along and floors it to whole seconds", async () => {
    rpcMock.mockResolvedValue({ data: { outcome: "ok" }, error: null });
    await expect(recordPortalVideoEvent("h", "sicherheit", "ended", 539.9)).resolves.toEqual({ ok: true, data: null });
    expect(rpcMock).toHaveBeenCalledWith("belehrung_portal_record_video_event", {
      p_session_hash: "h", p_stage: "sicherheit", p_event: "ended", p_position_seconds: 539,
    });
  });

  test("an end refused for incomplete playback is its own closed reason", async () => {
    rpcMock.mockResolvedValue({ data: { outcome: "playback_incomplete" }, error: null });
    await expect(recordPortalVideoEvent("h", "sicherheit", "ended", 540)).resolves.toEqual({
      ok: false, reason: "playback_incomplete",
    });
  });
});
