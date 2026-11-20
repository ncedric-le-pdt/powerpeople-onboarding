import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { getZvooveOshCatalog } from "@/lib/zvoove/osh-service";
import {
  approveOshMapping,
  getOshMappingOverview,
  proposeOshMapping,
  revokeOshMapping,
} from "@/lib/zvoove/outbound/osh-mapping";
import { OSH_TYPES } from "@/lib/zvoove/schemas/osh";

// Node APIs (crypto) - never the Edge runtime.
export const runtime = "nodejs";

// OPERATOR route for the zvoove OSH mapping. Same exposure model as the other internal routes: the app only
// listens on the loopback interface in production and nginx never proxies /api/internal; the bearer secret
// (BELEHRUNGEN_OSH_OPERATOR_SECRET, a value of its own, not the cron secret) is defense in depth.
//
// It can: read the live zvoove OSH catalog (read-only GET), show the mappings and their audit trail,
// record a proposal, approve a proposal with the exact approval sentence, and revoke a mapping.
// It can NOT write anything to zvoove and does not depend on, or change, the export gate.

const MAX_BODY_BYTES = 4_000;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function authorized(request: Request): Response | null {
  const expected = process.env.BELEHRUNGEN_OSH_OPERATOR_SECRET;
  if (!expected) {
    console.error("Belehrungen OSH operator route called with no BELEHRUNGEN_OSH_OPERATOR_SECRET configured");
    return json({ error: "Not configured." }, 503);
  }
  const header = request.headers.get("authorization") ?? "";
  const provided = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b) ? null : json({ error: "Unauthorized." }, 401);
}

const training = z.enum(["sicherheit", "folgebelehrung"]);
const oshType = z.enum(OSH_TYPES);
const actor = z.string().trim().min(1).max(80);

const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("propose"), training, oshType, key: z.string().min(1).max(10), proposedBy: actor }).strict(),
  z.object({ action: z.literal("approve"), proposalId: z.string().uuid(), approvedBy: actor, statement: z.string().min(1).max(400) }).strict(),
  z.object({ action: z.literal("revoke"), training, revokedBy: actor, reason: z.string().trim().min(1).max(300) }).strict(),
]);

/** Overview (mappings + audit trail); with ?catalog=safety|health the live zvoove catalog of that type as well. */
export async function GET(request: Request): Promise<Response> {
  const denied = authorized(request);
  if (denied) return denied;

  const overview = await getOshMappingOverview();
  if (overview === "error") return json({ error: "Could not read the mappings." }, 500);

  const catalogParam = new URL(request.url).searchParams.get("catalog");
  if (catalogParam === null) return json({ ...overview });

  const type = oshType.safeParse(catalogParam);
  if (!type.success) return json({ error: "catalog must be safety or health." }, 400);

  const catalog = await getZvooveOshCatalog(type.data);
  if (!catalog.success) return json({ error: "The zvoove catalog could not be read.", code: catalog.error.code }, 502);
  return json({
    ...overview,
    catalog: catalog.entries.map((e) => ({ oshType: e.oshType ?? null, key: e.key, name: e.name })),
  });
}

export async function POST(request: Request): Promise<Response> {
  const denied = authorized(request);
  if (denied) return denied;

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json({ error: "Request too large." }, 413);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return json({ error: "Invalid JSON." }, 400);
  }
  const body = bodySchema.safeParse(parsedJson);
  if (!body.success) return json({ error: "Invalid request." }, 400);

  switch (body.data.action) {
    case "propose": {
      const result = await proposeOshMapping({
        training: body.data.training,
        oshType: body.data.oshType,
        key: body.data.key,
        proposedBy: body.data.proposedBy,
      });
      if (result.success) {
        // The statement is returned so the approver sees exactly what is being approved.
        return json({ proposalId: result.proposalId, catalogName: result.catalogName, statement: result.statement }, 201);
      }
      if (result.reason === "catalog_unreadable") return json({ error: result.reason, code: result.error.code }, 502);
      return json({ error: result.reason }, result.reason === "not_in_catalog" ? 422 : 500);
    }
    case "approve": {
      const result = await approveOshMapping({
        proposalId: body.data.proposalId,
        approvedBy: body.data.approvedBy,
        statement: body.data.statement,
      });
      if (result.success) return json({ outcome: result.outcome, eventId: result.eventId });
      if (result.reason === "catalog_unreadable") return json({ error: result.reason, code: result.error.code }, 502);
      const status = result.reason === "store_failed" ? 500 : result.reason === "unknown_proposal" ? 404 : 409;
      return json({ error: result.reason }, status);
    }
    case "revoke": {
      const result = await revokeOshMapping({
        training: body.data.training,
        revokedBy: body.data.revokedBy,
        reason: body.data.reason,
      });
      if (result.success) return json({ revoked: result.revoked });
      return json({ error: result.reason }, result.reason === "invalid" ? 400 : 500);
    }
  }
}
