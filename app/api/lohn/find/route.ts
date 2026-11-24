import { verifyLohnSession } from "@/lib/lohn/session";
import { findLohnMatches, isLohnFindSource } from "@/lib/lohn/find-sources";
import { parseLohnSearch } from "@/lib/lohn/review-service";

export const runtime = "nodejs";

/**
 * Find-in-table backend for the Lohn tables: `GET ?source=lohn-<state>&term=<term>[&search=<current table filter>]`.
 * The caller comes only from the verified Lohn session; the lohn_* RPCs scope the branch.
 */
export async function GET(request: Request): Promise<Response> {
  const session = await verifyLohnSession();
  if (!session.valid) return Response.json({ error: "Unauthorized." }, { status: 401 });

  const url = new URL(request.url);
  const source = url.searchParams.get("source") ?? "";
  const term = (url.searchParams.get("term") ?? "").replace(/\s+/g, " ").trim().slice(0, 100);
  if (!isLohnFindSource(source)) return Response.json({ error: "Unknown source." }, { status: 400 });
  if (term === "") return Response.json({ matches: [], total: 0, truncated: false });

  // Filters of the archive tables; the other Lohn sources read only the table search.
  const params: Record<string, string> = {};
  for (const key of ["view", "outcome"] as const) {
    const value = url.searchParams.get(key);
    if (value) params[key] = value;
  }

  try {
    const result = await findLohnMatches(
      source,
      session.userId,
      term,
      parseLohnSearch(url.searchParams.get("search") ?? undefined),
      params,
    );
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch {
    console.error("Lohn find failed", { source });
    return Response.json({ error: "Search failed." }, { status: 500 });
  }
}
