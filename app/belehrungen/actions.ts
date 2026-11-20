"use server";

import { after } from "next/server";
import { runCompletionRecovery } from "@/lib/belehrungen/completion/service";
import { runCompletionExportJob } from "@/lib/zvoove/outbound/completion-export-service";
import { readPortalSessionHash } from "@/lib/belehrungen/portal-session";
import { runBelehrungOshExport } from "@/lib/zvoove/outbound/osh-export-service";
import {
  createPortalVideoUrls,
  getPortalStageQuestions,
  gradePortalStage,
  recordPortalVideoEvent,
  submitPortal,
  type SubmitResult,
  type VideoEvent,
  type VideoUrls,
} from "@/lib/belehrungen/portal-service";
import {
  isPortalStage,
  type ActionResult,
  type GradeResult,
  type StageQuestions,
} from "@/lib/belehrungen/portal-types";

// Server Actions of the employee portal. Every action re-reads the session
// cookie, validates its input shape and delegates to a database function
// that re-validates the session, the training order and every state
// transition. Nothing here, and nothing in the browser, decides
// authorization. Errors are mapped to a closed set of reasons.

const VIDEO_EVENTS: readonly VideoEvent[] = ["started", "position", "ended"];
const MAX_QUESTIONS = 20;
const MAX_OPTIONS = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function guarded<T>(run: (sessionHash: string) => Promise<ActionResult<T>>): Promise<ActionResult<T>> {
  const sessionHash = await readPortalSessionHash();
  if (!sessionHash) return { ok: false, reason: "session" };
  try {
    return await run(sessionHash);
  } catch {
    return { ok: false, reason: "error" };
  }
}

export async function getVideoUrlsAction(stage: string): Promise<ActionResult<VideoUrls>> {
  if (!isPortalStage(stage)) return { ok: false, reason: "invalid" };
  return guarded((hash) => createPortalVideoUrls(hash, stage));
}

/** Refused by the database ('video_required') until the end of playback is recorded. */
export async function getStageQuestionsAction(stage: string): Promise<ActionResult<StageQuestions>> {
  if (!isPortalStage(stage)) return { ok: false, reason: "invalid" };
  return guarded((hash) => getPortalStageQuestions(hash, stage));
}

export async function recordVideoEventAction(
  stage: string,
  event: string,
  positionSeconds?: number,
): Promise<ActionResult<null>> {
  if (!isPortalStage(stage) || !VIDEO_EVENTS.includes(event as VideoEvent)) return { ok: false, reason: "invalid" };
  if (positionSeconds !== undefined && (!Number.isFinite(positionSeconds) || positionSeconds < 0)) {
    return { ok: false, reason: "invalid" };
  }
  return guarded((hash) => recordPortalVideoEvent(hash, stage, event as VideoEvent, positionSeconds));
}

/** The selections are validated for shape only and forwarded; they are never logged or stored. */
export async function gradeStageAction(stage: string, answers: unknown): Promise<ActionResult<GradeResult>> {
  if (!isPortalStage(stage) || typeof answers !== "object" || answers === null || Array.isArray(answers)) {
    return { ok: false, reason: "invalid" };
  }
  const entries = Object.entries(answers as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_QUESTIONS) return { ok: false, reason: "invalid" };

  const clean: Record<string, string[]> = {};
  for (const [questionId, selected] of entries) {
    if (
      !UUID.test(questionId) ||
      !Array.isArray(selected) ||
      selected.length > MAX_OPTIONS ||
      !selected.every((id) => typeof id === "string" && UUID.test(id))
    ) {
      return { ok: false, reason: "invalid" };
    }
    clean[questionId] = [...new Set(selected as string[])];
  }
  return guarded((hash) => gradePortalStage(hash, stage, clean));
}

/** `confirmed` must be exactly `true`; the database checks it again. */
export async function submitBelehrungenAction(confirmed: boolean): Promise<ActionResult<SubmitResult>> {
  if (confirmed !== true) return { ok: false, reason: "not_confirmed" };
  const result = await guarded((hash) => submitPortal(hash, true));

  // BEL-P3: the immutable submission now exists. Generate its completion PDF after the response so
  // the employee never waits for it and its outcome can never change theirs. The sweep is
  // idempotent and lease-fenced; anything that goes wrong (failure, a restart before it runs,
  // `after` unavailable) is picked up by the durable recovery timer and the Office retry.
  if (result.ok && !result.data.alreadySubmitted) {
    try {
      after(async () => {
        await runCompletionRecovery({ limit: 5 });
        // BEL-CX: right after the PDF is finalized, export it to zvoove (no timer wait). A no-op while
        // ZVOOVE_COMPLETION_EXPORT_ENABLED is off; the applicant's result never depends on it, and the
        // durable export job picks up anything this run does not finish.
        await runCompletionExportJob({ limit: 3, budgetMs: 170_000 }).catch(() => undefined);
      });
    } catch {
      console.error("belehrung_completion_not_scheduled");
    }
  }
  // The OSH export of the new submission starts right away, also after the response. It reads the durable ledger
  // (queued by the same job), never decides anything the scheduled run would not, and is bounded and claim-fenced,
  // so it cannot duplicate a write. If it fails, is skipped, or the person is still a candidate, the five-minute
  // timer picks the record up. The completion never depends on zvoove.
  if (result.ok && !result.data.alreadySubmitted) {
    try {
      after(async () => {
        try {
          await runBelehrungOshExport({ attemptLimit: 5, examineLimit: 10, budgetMs: 30_000 });
        } catch {
          console.error("belehrung_osh_immediate_run_failed");
        }
      });
    } catch {
      console.error("belehrung_osh_not_scheduled");
    }
  }
  return result;
}
