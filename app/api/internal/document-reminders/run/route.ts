import { timingSafeEqual } from "node:crypto";
import { runAutomaticReminders } from "@/lib/applicants/reminder-service";
import { runLohnRejectionNotificationSweep } from "@/lib/lohn/rejection-branch-notification-service";

// Node APIs (crypto.timingSafeEqual) — this route can never run on the
// Edge runtime, same reasoning as the Office export route.
export const runtime = "nodejs";

// The calling unit gives up after 120 s (curl --max-time). No branch
// notification send starts later than this after the request began.
const NOTIFICATION_SEND_CUTOFF_MS = 90_000;

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/**
 * Trigger for the automatic reminder job (schedule v2: submission + 1 day, then first reminder + 5 days for the Infektionsschutz document only). Not reachable at all
 * from the public internet in production: the app process only binds
 * to 127.0.0.1 there (see the production systemd unit), and nginx never
 * proxies this path — the VM's own reminder-check systemd timer (see
 * deploy/systemd/) calls it over the loopback interface only. The
 * bearer-secret check below is defense-in-depth on top of that network
 * boundary, not the sole protection — it also makes this route safe to
 * exercise directly in any environment where the loopback restriction
 * doesn't apply (local dev, CI, a future staging deployment on a
 * different network topology).
 *
 * POST, not GET: this has a real, idempotent-but-side-effecting
 * mutation behind it (may send email, may write
 * applicant_document_reminders rows) — matching this codebase's own
 * "a route with side effects is never a plain revisitable GET"
 * convention (see the Office export route's own comment).
 *
 * Idempotent and safe under concurrent/overlapping invocations by
 * construction, not by anything this route does itself:
 * runAutomaticReminders() only ever records a reminder *after* Resend
 * confirms the send, and applicant_document_reminders' own partial
 * unique index (one automatic_reminder row per applicant, enforced by
 * Postgres) means two overlapping runs can each independently decide
 * "this applicant is still eligible", both send... — no: the very
 * first successful record wins the unique index, and the loser's
 * record call fails with a caught, swallowed error (see
 * office_record_document_reminder's own exception handling). The
 * narrow, accepted risk this leaves is a genuinely-concurrent pair of
 * runs both sending the *email* to the same applicant before either
 * has recorded — the systemd timer (see deploy/systemd/) is configured
 * so a new run never starts while a prior one is still in flight,
 * which is the actual mechanism preventing that in practice; this
 * route does not add its own additional locking on top of that,
 * since the database-level guarantee is what protects against a
 * double-*recorded* automatic reminder regardless.
 */
export async function POST(request: Request): Promise<Response> {
  const expectedSecret = process.env.DOCUMENT_REMINDER_CRON_SECRET;
  if (!expectedSecret) {
    console.error("Document reminder cron route called with no DOCUMENT_REMINDER_CRON_SECRET configured");
    return jsonError("Not configured.", 503);
  }

  const authHeader = request.headers.get("authorization") ?? "";
  const providedSecret = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";

  const expectedBuffer = Buffer.from(expectedSecret);
  const providedBuffer = Buffer.from(providedSecret);
  const isAuthorized =
    expectedBuffer.length === providedBuffer.length && timingSafeEqual(expectedBuffer, providedBuffer);

  if (!isAuthorized) {
    return jsonError("Unauthorized.", 401);
  }

  // The Lohn rejection branch notifications share this timer for their
  // retries. They run after the reminders, also when the reminders throw,
  // and never throw themselves, so neither job can change the other's result.
  const sendBefore = Date.now() + NOTIFICATION_SEND_CUTOFF_MS;
  let summary;
  let branchRejectionNotifications;
  try {
    summary = await runAutomaticReminders();
  } finally {
    branchRejectionNotifications = await runLohnRejectionNotificationSweep({ sendBefore });
  }
  return Response.json({ ...summary, branchRejectionNotifications });
}
