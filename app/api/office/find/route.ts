import { verifyOfficeSession } from "@/lib/office/session";
import { findMatches, isFindSource } from "@/lib/office/find-sources";

export const runtime = "nodejs";

// Filters of the tables the search runs on; each source reads only the ones it knows.
const ALLOWED_PARAMS = ["view", "outcome", "search", "status", "currentStatus", "workflowStatus", "sort", "dir", "ansicht", "q", "category"] as const;

/**
 * Find-in-table backend for the Office tables: `GET ?source=<table>&term=<term>[&<table filters>]`. The branch comes
 * only from the verified Office session, never from the request. Answers stable record ids with their page.
 */
export async function GET(request: Request): Promise<Response> {
  const session = await verifyOfficeSession();
  if (!session.valid) return Response.json({ error: "Unauthorized." }, { status: 401 });

  const url = new URL(request.url);
  const source = url.searchParams.get("source") ?? "";
  const term = (url.searchParams.get("term") ?? "").replace(/\s+/g, " ").trim().slice(0, 100);
  if (!isFindSource(source)) return Response.json({ error: "Unknown source." }, { status: 400 });
  if (term === "") return Response.json({ matches: [], total: 0, truncated: false });

  const params: Record<string, string> = {};
  for (const key of ALLOWED_PARAMS) {
    const value = url.searchParams.get(key);
    if (value) params[key] = value;
  }

  try {
    return Response.json(await findMatches(source, session.branch, term, params), { headers: { "Cache-Control": "no-store" } });
  } catch {
    console.error("Office find failed", { source });
    return Response.json({ error: "Search failed." }, { status: 500 });
  }
}
