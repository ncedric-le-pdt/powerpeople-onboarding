import { timingSafeEqual } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";

// Node APIs (crypto) - never the Edge runtime.
export const runtime = "nodejs";

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/**
 * Automatic archive of applicants 10 calendar days after a successful export
 * (internal_run_applicant_auto_archive). Triggered by the VM's own systemd
 * timer over the loopback interface (deploy/systemd/); never proxied by
 * nginx. The bearer secret is defense in depth on top of that boundary.
 *
 * Safe to run repeatedly and concurrently: the database serializes runs,
 * archives idempotently and never touches an applicant with a pending or
 * uncertain export. Until `auto_archive_enabled` is switched on in the
 * database the run only evaluates and reports counts. The response contains
 * counts only, never applicant data. POST because it has side effects.
 */
export async function POST(request: Request): Promise<Response> {
  const expectedSecret = process.env.APPLICANT_ARCHIVE_CRON_SECRET;
  if (!expectedSecret) {
    console.error("Applicant archive route called with no APPLICANT_ARCHIVE_CRON_SECRET configured");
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

  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("internal_run_applicant_auto_archive", { p_batch_size: 100 });
  if (error) {
    console.error("Applicant auto-archive run failed", { code: error.code ?? "UNKNOWN" });
    return jsonError("Run failed.", 500);
  }
  const row = (data as Record<string, unknown>[] | null)?.[0];
  if (!row) {
    console.error("Applicant auto-archive run failed", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    return jsonError("Run failed.", 500);
  }
  // Second step: route archived applicants whose 35 days of inactivity are over to Aufbewahrung or Löschprüfung.
  // Off by default (lifecycle_routing_enabled): the run then only evaluates. A failure here never hides the archive result.
  let routing: Record<string, unknown> | null = null;
  const routed = await supabase.rpc("internal_run_applicant_lifecycle_routing", { p_batch_size: 100 });
  if (routed.error) {
    console.error("Applicant lifecycle routing run failed", { code: routed.error.code ?? "UNKNOWN" });
  } else {
    const r = (routed.data as Record<string, unknown>[] | null)?.[0];
    if (r) routing = { mode: r.mode, evaluated: r.evaluated, routed: r.routed, skippedInFlight: r.skipped_in_flight, skippedOther: r.skipped_other, failed: r.failed };
  }
  return Response.json({
    routing,
    mode: row.mode,
    evaluated: row.evaluated,
    archived: row.archived,
    skippedInFlight: row.skipped_in_flight,
    skippedOther: row.skipped_other,
    failed: row.failed,
  });
}
