import { timingSafeEqual } from "node:crypto";
import { runBelehrungPeExport } from "@/lib/zvoove/outbound/pe-export-service";

// Node APIs (crypto, PDF bytes from storage) - never the Edge runtime.
export const runtime = "nodejs";

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/**
 * Uploads finalized Belehrungsnachweis PDFs to the employee's zvoove file store and reconciles earlier
 * uncertain uploads. Triggered over the loopback interface only (never proxied by nginx); the bearer secret
 * is defense in depth. A no-op unless BELEHRUNGEN_PE_EXPORT_ENABLED=true AND the audited policy holds a
 * cutoff and an approved destination. POST because it has side effects.
 */
export async function POST(request: Request): Promise<Response> {
  const expectedSecret = process.env.BELEHRUNGEN_PE_CRON_SECRET;
  if (!expectedSecret) {
    console.error("Belehrungen PE export route called with no BELEHRUNGEN_PE_CRON_SECRET configured");
    return jsonError("Not configured.", 503);
  }

  const authHeader = request.headers.get("authorization") ?? "";
  const providedSecret = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";

  const expectedBuffer = Buffer.from(expectedSecret);
  const providedBuffer = Buffer.from(providedSecret);
  const isAuthorized =
    expectedBuffer.length === providedBuffer.length && timingSafeEqual(expectedBuffer, providedBuffer);
  if (!isAuthorized) return jsonError("Unauthorized.", 401);

  return Response.json(await runBelehrungPeExport());
}
