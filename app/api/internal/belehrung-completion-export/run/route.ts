import { timingSafeEqual } from "node:crypto";
import { runCompletionExportJob } from "@/lib/zvoove/outbound/completion-export-service";

// Node APIs (crypto, fs for the embedded font) - never the Edge runtime.
export const runtime = "nodejs";

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/**
 * Durable recovery for the Belehrungsnachweis PDF export to the zvoove candidate PE Kontakt: queues finalized
 * documents that have no ledger row, releases stale claims, and processes what is due (the normal path runs
 * right after the PDF is finalized; this is the safety net). Loopback only (never proxied by nginx); the bearer
 * secret is defense in depth. A no-op unless ZVOOVE_COMPLETION_EXPORT_ENABLED=true. POST: it has side effects.
 */
export async function POST(request: Request): Promise<Response> {
  const expectedSecret = process.env.BELEHRUNG_COMPLETION_EXPORT_CRON_SECRET;
  if (!expectedSecret) {
    console.error("Belehrung completion export route called with no BELEHRUNG_COMPLETION_EXPORT_CRON_SECRET configured");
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

  const summary = await runCompletionExportJob();
  return Response.json(summary);
}
