import { timingSafeEqual } from "node:crypto";
import { runBelehrungOshExport } from "@/lib/zvoove/outbound/osh-export-service";

// Node APIs (crypto, fs for the embedded font) - never the Edge runtime.
export const runtime = "nodejs";

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/**
 * Exports submitted Belehrung dates to the zvoove employee OSH record and reconciles earlier uncertain
 * writes. Triggered over the loopback interface only (never proxied by nginx); the bearer secret is
 * defense in depth. A no-op unless BELEHRUNGEN_OSH_EXPORT_ENABLED=true. POST because it has side effects.
 */
export async function POST(request: Request): Promise<Response> {
  const expectedSecret = process.env.BELEHRUNGEN_OSH_CRON_SECRET;
  if (!expectedSecret) {
    console.error("Belehrungen OSH export route called with no BELEHRUNGEN_OSH_CRON_SECRET configured");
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

  const summary = await runBelehrungOshExport();
  // Counters only (no ids, names or dates): enough to see in the journal that the job works and how far it got.
  console.info("belehrung_osh_export_run", summary);
  return Response.json(summary);
}
