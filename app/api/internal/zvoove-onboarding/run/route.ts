import { timingSafeEqual } from "node:crypto";
import { runZvooveOnboardingCycle, classifyOnboardingCycle } from "@/lib/zvoove/onboarding-cycle";

// Node APIs (crypto.timingSafeEqual) — this route can never run on the
// Edge runtime, same reasoning as the document-reminder route.
export const runtime = "nodejs";

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/**
 * Trigger for the Zvoove onboarding cycle (Ticket T8A) — ingestion,
 * inbound processing/import, and invitation processing, run exactly
 * once each per request via runZvooveOnboardingCycle().
 *
 * Intended to be reached only via the loopback interface (127.0.0.1),
 * by this VM's own systemd timer (see deploy/systemd/) — not from a
 * browser or any external caller. Whether the production nginx
 * configuration additionally blocks external access to this path could
 * NOT be confirmed from this repository: only a Storage-proxy nginx
 * snippet is committed here (deploy/nginx/supabase-storage-proxy.conf),
 * and its own comment describes the real, uncommitted production
 * server block as proxying via a generic `location /` to this Next.js
 * app with no documented exclusion for internal-only paths. This route
 * therefore does NOT rely on network placement as its protection — the
 * bearer-secret check below is the primary, mandatory safeguard, not
 * merely defense-in-depth on top of an assumed network boundary.
 *
 * POST, not GET: this has a real, side-effecting sequence behind it
 * (may discover/import candidates, may send email) — matching this
 * codebase's own "a route with side effects is never a plain
 * revisitable GET" convention (see the document-reminder route's own
 * comment).
 *
 * Safe under overlapping/concurrent invocations by construction, not
 * by anything this route does itself: runZvooveOnboardingCycle() calls
 * three stages whose own database-level fencing (T4's ingestion lease,
 * T5's and T6's per-row claim fencing) already tolerates genuine
 * concurrent execution — proven by their own existing "two workers
 * racing the same claim" tests. This route adds no lock of its own; a
 * curl client timing out and a later invocation reaching the server
 * while the earlier one is still executing is exactly the case that
 * existing fencing already covers (see the T8 architecture report for
 * why introducing a new outer lock here would be redundant).
 */
export async function POST(request: Request): Promise<Response> {
  const expectedSecret = process.env.ZVOOVE_ONBOARDING_CRON_SECRET;
  if (!expectedSecret) {
    console.error("Zvoove onboarding cron route called with no ZVOOVE_ONBOARDING_CRON_SECRET configured");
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
    summary = await runZvooveOnboardingCycle();
  } catch {
    // Should never happen — runZvooveOnboardingCycle's own runStage
    // helper already catches every stage's own exception. This is the
    // final defensive net for a bug in the orchestrator's own glue
    // code, not an expected path. No summary exists to return.
    console.error("zvoove_onboarding_cycle_unexpected_error");
    return jsonError("Internal error.", 500);
  }

  const classification = classifyOnboardingCycle(summary);
  const status = classification === "unexpected_error" ? 500 : classification === "configuration_missing" ? 503 : 200;

  return Response.json(summary, { status });
}
