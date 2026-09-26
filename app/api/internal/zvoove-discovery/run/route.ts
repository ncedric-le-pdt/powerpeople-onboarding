import { timingSafeEqual } from "node:crypto";
import { runZvooveDiscoveryCycle, classifyDiscoveryCycle } from "@/lib/zvoove/discovery-cycle";

// Node APIs (crypto.timingSafeEqual) — this route can never run on the
// Edge runtime, same reasoning as the other internal cron routes.
export const runtime = "nodejs";

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/**
 * Trigger for the fast Zvoove candidate-list discovery cycle (Tickets
 * 2-5, invitation handoff added afterward) — runs
 * runZvooveDiscoveryCycle() (candidate-list discovery/import, then
 * invitation processing), never the changelog's own
 * ingestion/processing/invitation cycle (runZvooveOnboardingCycle,
 * triggered by the separate, now-disabled
 * powerpeople-zvoove-onboarding.timer). A dedicated secret
 * (ZVOOVE_DISCOVERY_CRON_SECRET) keeps the two internal routes
 * independently authenticated, matching this codebase's own
 * one-secret-per-job convention.
 *
 * Intended to be reached only via the loopback interface (127.0.0.1),
 * by this VM's own systemd timer — see the document-reminder and
 * zvoove-onboarding routes' own comments for why the bearer-secret
 * check below is the primary safeguard, not merely defense-in-depth on
 * an assumed network boundary.
 *
 * POST, not GET: has a real, side-effecting sequence behind it (may
 * discover/import candidates, may send an invitation email).
 *
 * Never logs the bearer secret, and the sweep itself never logs
 * applicant PII (name/email/phone) or a raw Zvoove resource id — only
 * fixed operation-name strings and safe error codes, matching every
 * other internal Zvoove code path.
 *
 * Safe under overlapping/concurrent invocations by construction: the
 * sweep's own discover/claim RPCs rely on the same unique-constraint
 * and per-row claim fencing already proven safe under concurrent
 * execution elsewhere in this codebase — this route adds no lock of
 * its own, and none is needed.
 */
export async function POST(request: Request): Promise<Response> {
  const expectedSecret = process.env.ZVOOVE_DISCOVERY_CRON_SECRET;
  if (!expectedSecret) {
    console.error("Zvoove discovery cron route called with no ZVOOVE_DISCOVERY_CRON_SECRET configured");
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

  let summary;
  try {
    summary = await runZvooveDiscoveryCycle();
  } catch {
    // Should never happen — runZvooveDiscoveryCycle's own runStage
    // helper already catches every stage's own exception. This is the
    // final defensive net for a bug in the orchestrator's own glue
    // code, not an expected path. No summary exists to return.
    console.error("zvoove_discovery_cycle_unexpected_error");
    return jsonError("Internal error.", 500);
  }

  const classification = classifyDiscoveryCycle(summary);
  const status =
    classification === "unexpected_error"
      ? 500
      : classification === "configuration_missing" || classification === "discovery_unavailable"
        ? 503
        : 200;

  return Response.json(summary, { status });
}
