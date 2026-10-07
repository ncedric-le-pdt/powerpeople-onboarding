import { timingSafeEqual } from "node:crypto";
import { runZvooveDiscoveryCycle, classifyDiscoveryCycle } from "@/lib/zvoove/discovery-cycle";

// Node APIs (crypto.timingSafeEqual) — this route can never run on the
// Edge runtime, same reasoning as the other internal cron routes.
export const runtime = "nodejs";

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/**
 * Trigger for the Zvoove discovery cycle — runs runZvooveDiscoveryCycle()
 * (continuity-gated candidate-list discovery/import, then invitation
 * processing). Authenticated with ZVOOVE_DISCOVERY_CRON_SECRET.
 *
 * Intended to be reached only via the loopback interface (127.0.0.1),
 * by this VM's own systemd timer. Whether the production nginx
 * configuration additionally blocks external access to this path could
 * not be confirmed from this repository, so this route does NOT rely on
 * network placement: the bearer-secret check below is the primary,
 * mandatory safeguard.
 *
 * POST, not GET: has a real, side-effecting sequence behind it (may
 * discover/stage/import candidates, may send an invitation email).
 *
 * Never logs the bearer secret, and the sweep itself never logs
 * applicant PII (name/email/phone) or a raw Zvoove resource id — only
 * fixed operation-name strings and safe error codes.
 *
 * Safe under overlapping/concurrent invocations by construction: the
 * sweep's continuity decision is taken under a database row lock, and its
 * record/claim RPCs rely on unique-constraint and per-row claim fencing —
 * this route adds no lock of its own, and none is needed.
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
