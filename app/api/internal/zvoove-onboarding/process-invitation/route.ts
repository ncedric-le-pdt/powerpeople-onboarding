import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  processInvitationForApplicant,
  type TargetedInvitationOutcome,
} from "@/lib/zvoove/invitation/targeted-processing-service";

// Node APIs (crypto.timingSafeEqual) — same reasoning as the combined
// onboarding-cycle route.
export const runtime = "nodejs";

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

const requestBodySchema = z
  .object({
    applicantId: z.string().uuid(),
  })
  .strict();

// Derived from the service's own outcome union, never hand-maintained
// separately — this route stays automatically type-aligned with
// whatever processInvitationForApplicant (and, transitively,
// processZvooveInvitation) can actually return. Never echoed with any
// other field: no applicantId, invitationId, email, name,
// Personalnummer, token, hash, or provider detail ever crosses this
// boundary.
type ReportableOutcome = TargetedInvitationOutcome["outcome"];

/**
 * Targeted counterpart to POST /api/internal/zvoove-onboarding/run
 * (Ticket T-EMAIL-ACTIVATION) — processes invitation work for exactly
 * one already-imported applicant, without running Zvoove ingestion,
 * candidate processing, or any other Zvoove-onboarding stage.
 *
 * Intended for the same internal-only invocation model as the other
 * two internal routes (see run/route.ts's own header comment on why
 * the bearer-secret check is the primary safeguard, not network
 * placement) — a dedicated secret, not the combined-cycle route's own,
 * so this more targeted, operator-invoked capability can be rotated
 * and audited independently of the always-running systemd timer's
 * credential.
 *
 * POST, not GET: has a real, side-effecting sequence behind it (may
 * send email), matching this codebase's established convention.
 *
 * Delegates every business decision to processInvitationForApplicant()
 * — this route is a pure authentication + input-validation boundary,
 * never orchestration logic of its own. See that function's own header
 * comment for the exact sequence and why a global reconciliation call
 * can never result in this route processing any applicant other than
 * the one requested.
 */
export async function POST(request: Request): Promise<Response> {
  const expectedSecret = process.env.ZVOOVE_TARGETED_INVITATION_CRON_SECRET;
  if (!expectedSecret) {
    console.error("Zvoove targeted invitation route called with no ZVOOVE_TARGETED_INVITATION_CRON_SECRET configured");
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

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError("Invalid request body.", 400);
  }

  const parsed = requestBodySchema.safeParse(body);
  if (!parsed.success) {
    return jsonError("Invalid request body.", 400);
  }

  let result: { outcome: ReportableOutcome };
  try {
    result = await processInvitationForApplicant(parsed.data.applicantId);
  } catch {
    // Should never happen — every awaited call inside
    // processInvitationForApplicant already reduces its own failures to
    // a typed outcome. Final defensive net for a bug in this function's
    // own glue code, not an expected path.
    console.error("zvoove_targeted_invitation_route_unexpected_error");
    return jsonError("Internal error.", 500);
  }

  return Response.json({ outcome: result.outcome }, { status: 200 });
}
