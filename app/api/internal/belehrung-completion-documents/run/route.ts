import { timingSafeEqual } from "node:crypto";
import { runCompletionRecovery } from "@/lib/belehrungen/completion/service";

// Node APIs (crypto, fs for the embedded font) - never the Edge runtime.
export const runtime = "nodejs";

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/**
 * Durable recovery for the Belehrungen completion document: generates every document that is due
 * (missing, pending, failed within the automatic bound and past its backoff, or interrupted).
 * Triggered by the VM's own systemd timer over the loopback interface (deploy/systemd/); never
 * proxied by nginx. The bearer secret is defense in depth on top of that network boundary.
 * Idempotent and safe under overlapping runs: the database lease lets exactly one generator work
 * on a document and a finalized document is never regenerated. POST because it has side effects.
 */
export async function POST(request: Request): Promise<Response> {
  const expectedSecret = process.env.BELEHRUNG_COMPLETION_CRON_SECRET;
  if (!expectedSecret) {
    console.error("Belehrung completion document recovery route called with no BELEHRUNG_COMPLETION_CRON_SECRET configured");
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

  const summary = await runCompletionRecovery();
  return Response.json(summary);
}
