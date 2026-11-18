import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { toPublicStorageUrl } from "@/lib/supabase/urls";
import { hashResumeToken } from "@/lib/applicants/tokens";
import {
  PORTAL_SESSION_TTL_SECONDS,
  generatePortalSessionId,
  hashPortalSessionId,
} from "@/lib/belehrungen/portal-session";
import {
  CONFIRMATION_CHECKBOX_LABEL,
  CONFIRMATION_DECLARATION,
  CONFIRMATION_TEXT_VERSION,
  optionFeedbackState,
  type ActionResult,
  type GradeResult,
  type PortalFailureReason,
  isQuestionFormat,
  type PortalQuestion,
  type PortalStage,
  type PortalState,
  type PortalStageContent,
  type StageQuestions,
} from "@/lib/belehrungen/portal-types";

// Every call passes the SHA-256 of the session cookie, never the cookie
// value. The database re-validates the session (and the invitation token
// behind it) on every call; nothing here decides authorization.
// Logging: a fixed operation string and the error code only — never
// tokens, session ids, hashes, answer selections or personal data.

export const VIDEO_BUCKET = "belehrung-videos";
const VIDEO_URL_EXPIRY_SECONDS = 60 * 60;

type Json = Record<string, unknown>;

function logFailure(operation: string, code: string | undefined | null) {
  console.error(operation, { code: code ?? "UNKNOWN" });
}

async function callRpc(operation: string, fn: string, args: Record<string, unknown>): Promise<Json> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc(fn, args);
  if (error || !data || typeof data !== "object") {
    logFailure(operation, error?.code);
    throw new Error(operation);
  }
  return data as Json;
}

const OUTCOME_REASONS: Record<string, PortalFailureReason> = {
  invalid_session: "session",
  locked: "locked",
  not_available: "unavailable",
  submitted: "submitted",
  video_required: "video_required",
  invalid_input: "invalid",
  invalid_transition: "invalid",
  incomplete: "incomplete",
  not_confirmed: "not_confirmed",
};

function failure(outcome: unknown): { ok: false; reason: PortalFailureReason } {
  return { ok: false, reason: OUTCOME_REASONS[String(outcome)] ?? "error" };
}

// ---------------------------------------------------------------- sessions

export type OpenSessionResult =
  | { outcome: "created"; sessionId: string; expiresAt: Date }
  | { outcome: "expired" | "invalid" };

/** Exchanges an invitation token for a server-side session. The raw token is hashed here. */
export async function openPortalSession(rawToken: string): Promise<OpenSessionResult> {
  if (!rawToken || rawToken.length > 200) return { outcome: "invalid" };

  const sessionId = generatePortalSessionId();
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("belehrung_portal_open_session", {
    p_token_hash: hashResumeToken(rawToken),
    p_session_hash: hashPortalSessionId(sessionId),
    p_session_ttl_seconds: PORTAL_SESSION_TTL_SECONDS,
  });
  if (error) {
    logFailure("Failed to open Belehrungen portal session", error.code);
    throw new Error("Failed to open Belehrungen portal session");
  }

  const row = Array.isArray(data) ? data[0] : data;
  if (row?.outcome === "created" && row.expires_at) {
    return { outcome: "created", sessionId, expiresAt: new Date(row.expires_at) };
  }
  return { outcome: row?.outcome === "expired" ? "expired" : "invalid" };
}

// ------------------------------------------------------------------- state

/** null = no valid session (missing, expired, revoked or link revoked). */
export async function getPortalState(sessionHash: string): Promise<PortalState | null> {
  const r = await callRpc("Failed to load Belehrungen portal state", "belehrung_portal_get_state", {
    p_session_hash: sessionHash,
  });
  if (r.outcome !== "ok") return null;

  const stages = (r.stages as Json[]).map((s) => ({
    stage: s.stage as PortalStage,
    unlocked: s.unlocked === true,
    available: s.available === true,
    videoStarted: s.video_started === true,
    videoEnded: s.video_ended === true,
    passed: s.passed === true,
    passedAt: (s.passed_at as string | null) ?? null,
    attemptCount: Number(s.attempt_count ?? 0),
  }));

  return {
    firstName: (r.first_name as string | null) ?? null,
    cycleStatus: r.cycle_status as PortalState["cycleStatus"],
    submittedAt: (r.submitted_at as string | null) ?? null,
    canSubmit: r.can_submit === true,
    stages,
  };
}

function parseQuestions(raw: unknown): PortalQuestion[] {
  return (raw as Json[]).map((q) => ({
    id: q.id as string,
    position: Number(q.position),
    prompt: q.prompt as string,
    options: (q.options as Json[]).map((o) => ({
      id: o.id as string,
      position: Number(o.position),
      label: o.label as string,
    })),
  }));
}

export type OpenStageResult = { ok: true; content: PortalStageContent } | { ok: false; reason: PortalFailureReason };

export async function openPortalStage(sessionHash: string, stage: PortalStage): Promise<OpenStageResult> {
  const r = await callRpc("Failed to open Belehrungen stage", "belehrung_portal_open_stage", {
    p_session_hash: sessionHash,
    p_stage: stage,
  });
  if (r.outcome !== "ok") return failure(r.outcome);

  return {
    ok: true,
    content: {
      stage,
      durationSeconds: Number(r.duration_seconds),
      hasSubtitles: r.has_subtitles === true,
      videoStarted: r.video_started === true,
      videoEnded: r.video_ended === true,
      passed: r.passed === true,
      lastPositionSeconds: Number(r.last_position_seconds ?? 0),
      attemptCount: Number(r.attempt_count ?? 0),
      questionFormat: isQuestionFormat(r.question_format) ? r.question_format : "legacy_five_multi",
      questions: parseQuestions(r.questions),
    },
  };
}

/**
 * The questions of a stage, available only after the database has recorded
 * the end of playback ('video_required' before that).
 */
export async function getPortalStageQuestions(
  sessionHash: string,
  stage: PortalStage,
): Promise<ActionResult<StageQuestions>> {
  const r = await callRpc("Failed to load Belehrungen questions", "belehrung_portal_get_questions", {
    p_session_hash: sessionHash,
    p_stage: stage,
  });
  if (r.outcome !== "ok") return failure(r.outcome);
  return {
    ok: true,
    data: {
      questionFormat: isQuestionFormat(r.question_format) ? r.question_format : "legacy_five_multi",
      questions: parseQuestions(r.questions),
    },
  };
}

// ------------------------------------------------------------------- video

export type VideoUrls = { videoUrl: string; subtitleUrl: string | null };

/** Short-lived signed URLs for the video pinned to this employee's stage. */
export async function createPortalVideoUrls(
  sessionHash: string,
  stage: PortalStage,
): Promise<ActionResult<VideoUrls>> {
  const r = await callRpc("Failed to authorize Belehrungen video", "belehrung_portal_video_access", {
    p_session_hash: sessionHash,
    p_stage: stage,
  });
  if (r.outcome !== "ok") return failure(r.outcome);

  const storage = createAdminClient().storage.from(VIDEO_BUCKET);
  const video = await storage.createSignedUrl(r.storage_path as string, VIDEO_URL_EXPIRY_SECONDS);
  if (video.error || !video.data) {
    logFailure("Failed to sign Belehrungen video URL", video.error?.name);
    return { ok: false, reason: "error" };
  }

  let subtitleUrl: string | null = null;
  if (typeof r.subtitle_path === "string") {
    const subtitle = await storage.createSignedUrl(r.subtitle_path, VIDEO_URL_EXPIRY_SECONDS);
    // Subtitles are optional: a failure never blocks the video.
    if (subtitle.data) subtitleUrl = toPublicStorageUrl(subtitle.data.signedUrl);
  }

  return { ok: true, data: { videoUrl: toPublicStorageUrl(video.data.signedUrl), subtitleUrl } };
}

export type VideoEvent = "started" | "position" | "ended";

export async function recordPortalVideoEvent(
  sessionHash: string,
  stage: PortalStage,
  event: VideoEvent,
  positionSeconds?: number,
): Promise<ActionResult<null>> {
  const r = await callRpc("Failed to record Belehrungen video event", "belehrung_portal_record_video_event", {
    p_session_hash: sessionHash,
    p_stage: stage,
    p_event: event,
    p_position_seconds: positionSeconds === undefined ? null : Math.max(0, Math.floor(positionSeconds)),
  });
  return r.outcome === "ok" ? { ok: true, data: null } : failure(r.outcome);
}

// ----------------------------------------------------------------- grading

/**
 * Grades one attempt in the database. The selections are passed through and
 * never logged, cached or stored: the response is derived from them and the
 * caller discards them.
 */
export async function gradePortalStage(
  sessionHash: string,
  stage: PortalStage,
  answers: Record<string, string[]>,
): Promise<ActionResult<GradeResult>> {
  const r = await callRpc("Failed to grade Belehrungen questionnaire", "belehrung_portal_grade", {
    p_session_hash: sessionHash,
    p_stage: stage,
    p_answers: answers,
  });
  if (r.outcome !== "graded") return failure(r.outcome);

  return {
    ok: true,
    data: {
      passed: r.passed === true,
      questions: (r.questions as Json[]).map((q) => ({
        questionId: q.question_id as string,
        correct: q.correct === true,
        options: (q.options as Json[]).map((o) => ({
          optionId: o.option_id as string,
          isCorrect: o.is_correct === true,
          selected: o.selected === true,
          state: optionFeedbackState(o.is_correct === true, o.selected === true),
        })),
      })),
    },
  };
}

// -------------------------------------------------------------- submission

export type SubmitResult = { submittedAt: string; alreadySubmitted: boolean };

export async function submitPortal(sessionHash: string, confirmed: boolean): Promise<ActionResult<SubmitResult>> {
  const r = await callRpc("Failed to submit Belehrungen", "belehrung_portal_submit", {
    p_session_hash: sessionHash,
    p_confirmed: confirmed,
    p_confirmation_text_version: CONFIRMATION_TEXT_VERSION,
    p_confirmation_text: `${CONFIRMATION_DECLARATION}\n${CONFIRMATION_CHECKBOX_LABEL}`,
  });
  if (r.outcome === "submitted" || r.outcome === "already_submitted") {
    return {
      ok: true,
      data: { submittedAt: r.submitted_at as string, alreadySubmitted: r.outcome === "already_submitted" },
    };
  }
  return failure(r.outcome);
}
