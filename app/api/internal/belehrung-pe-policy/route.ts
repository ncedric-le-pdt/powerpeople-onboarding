import { timingSafeEqual } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { isBelehrungPeExportEnabled } from "@/lib/zvoove/outbound/pe-export-gate";
import { getPePolicy } from "@/lib/zvoove/outbound/pe-export-rpc";

export const runtime = "nodejs";

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

function authorized(request: Request): Response | null {
  const expected = process.env.BELEHRUNGEN_PE_OPERATOR_SECRET;
  if (!expected) return jsonError("Not configured.", 503);
  const header = request.headers.get("authorization") ?? "";
  const provided = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b) ? null : jsonError("Unauthorized.", 401);
}

/**
 * Operator-only audit of the BEL-P9 policy (go-live cutoff, approved zvoove destination). Loopback only, never
 * proxied; own bearer secret. Writes only to PowerPeople's own audit table, NEVER to zvoove. GET reads the
 * effective policy and the ledger counts.
 */
export async function GET(request: Request): Promise<Response> {
  const denied = authorized(request);
  if (denied) return denied;
  const policy = await getPePolicy();
  if (policy === "error") return jsonError("Policy unreadable.", 500);
  const { data, error } = await createAdminClient().from("belehrung_pe_exports").select("status");
  if (error) return jsonError("Ledger unreadable.", 500);
  const counts: Record<string, number> = {};
  for (const row of (data ?? []) as { status: string }[]) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return Response.json({ exportEnabled: isBelehrungPeExportEnabled(), policy, counts });
}

const ERROR_BY_CODE: Record<string, [string, number]> = {
  P0011: ["The approval statement does not match.", 422],
  P0012: ["The cutoff was rejected (not in the past, forward only).", 422],
  P0004: ["Invalid input.", 400],
};

export async function POST(request: Request): Promise<Response> {
  const denied = authorized(request);
  if (denied) return denied;

  let body: { action?: unknown; cutoff?: unknown; category?: unknown; kind?: unknown; by?: unknown; statement?: unknown };
  try {
    body = await request.json();
  } catch {
    return jsonError("Invalid JSON.", 400);
  }
  if (typeof body.by !== "string" || typeof body.statement !== "string") return jsonError("by and statement are required.", 400);

  const admin = createAdminClient();
  let result;
  if (body.action === "set_cutoff") {
    if (typeof body.cutoff !== "string" || Number.isNaN(Date.parse(body.cutoff))) return jsonError("cutoff must be an ISO timestamp.", 400);
    result = await admin.rpc("internal_belehrung_pe_set_cutoff", {
      p_cutoff: new Date(body.cutoff).toISOString(),
      p_actor: body.by,
      p_statement: body.statement,
    });
  } else if (body.action === "approve_destination") {
    if (typeof body.category !== "string") return jsonError("category is required.", 400);
    if (body.kind !== "pe" && body.kind !== "si") return jsonError("kind must be 'pe' or 'si'.", 400);
    result = await admin.rpc("internal_belehrung_pe_approve_destination", {
      p_kind: body.kind,
      p_category: body.category,
      p_actor: body.by,
      p_statement: body.statement,
    });
  } else {
    return jsonError("Unknown action.", 400);
  }
  if (result.error) {
    const [message, status] = ERROR_BY_CODE[result.error.code ?? ""] ?? ["Could not record the policy.", 500];
    return jsonError(message, status);
  }
  return Response.json({ recorded: true, policy: await getPePolicy() });
}
