import { timingSafeEqual } from "node:crypto";
import { runBelehrungenJobs } from "@/lib/belehrungen/jobs-service";

export const runtime = "nodejs";

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/**
 * Durable Belehrungen job: reminders for open invitations and the annual
 * renewal invitation. Triggered by the VM's own systemd timer over the
 * loopback interface (deploy/systemd/); never proxied by nginx. The
 * bearer secret is defense in depth on top of that.
 *
 * Fully gated (send mode, code-level unlock, database live_sending_enabled,
 * automatic_reminders_enabled / automatic_renewal_enabled): with the
 * defaults it sends nothing. Idempotent: every send has a durable request
 * key and a database claim, so overlapping or repeated runs send once.
 */
export async function POST(request: Request): Promise<Response> {
  const expectedSecret = process.env.BELEHRUNGEN_JOBS_CRON_SECRET;
  if (!expectedSecret) {
    console.error("Belehrungen job route called with no BELEHRUNGEN_JOBS_CRON_SECRET configured");
    return jsonError("Not configured.", 503);
  }

  const authHeader = request.headers.get("authorization") ?? "";
  const providedSecret = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";

  const expectedBuffer = Buffer.from(expectedSecret);
  const providedBuffer = Buffer.from(providedSecret);
  const isAuthorized =
    expectedBuffer.length === providedBuffer.length && timingSafeEqual(expectedBuffer, providedBuffer);
  if (!isAuthorized) return jsonError("Unauthorized.", 401);

  return Response.json(await runBelehrungenJobs());
}
