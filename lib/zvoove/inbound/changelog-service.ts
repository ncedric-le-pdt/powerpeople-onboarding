import "server-only";
import { zvooveGet } from "../http-client";
import { zvooveCandidateChangelogPageSchema, type ZvooveCandidateChangelogPage } from "./schemas/changelog";
import { type ZvooveError, zvooveError } from "../errors";

export type GetZvooveCandidateChangelogPageResult =
  | { success: true; page: ZvooveCandidateChangelogPage }
  | { success: false; error: ZvooveError };

export type GetZvooveCandidateChangelogPageParams = {
  from: string;
  to: string;
  pageNumber: number;
  pageSize?: number;
};

// Documented max for this endpoint. Exported so callers (specifically
// ingestion-service.ts's own pagination-safety checks) can validate the
// response's echoed pageSize against the exact value actually
// requested, without redeclaring/duplicating this constant.
export const DEFAULT_PAGE_SIZE = 20;

/**
 * Fetches one page of GET /temp-staffing-de/v3/candidates/changelog
 * within a From/To window. Never sends LastId — the documented item
 * schema has no per-entry id to read back and pass forward (confirmed
 * during T3's investigation), so correctness here depends only on
 * From/To windowing and PageNumber/PageSize pagination, never on that
 * parameter.
 *
 * OnlyLatestPerCandidate is deliberately "false" — per its own
 * documented meaning ("if true, only return the latest changelog entry
 * per candidate; otherwise, return all changelog entries"), setting it
 * true would let a candidate that is created and then modified again
 * within the same window collapse down to just its latest entry (e.g.
 * "Updated"), silently hiding the "Inserted" event this integration
 * exists to detect. Returning every entry lets the caller filter for
 * "Inserted" itself without ever risking that collapse; a candidate
 * appearing more than once (including more than once as "Inserted")
 * is already safe by construction — zvoove_inbound_discover_candidate
 * upserts on a full unique constraint, never partial-by-status.
 *
 * Pure read: never writes to Zvoove or to PowerPeople's own database.
 */
export async function getZvooveCandidateChangelogPage(
  params: GetZvooveCandidateChangelogPageParams,
): Promise<GetZvooveCandidateChangelogPageResult> {
  const pageSize = params.pageSize ?? DEFAULT_PAGE_SIZE;
  const query = new URLSearchParams({
    From: params.from,
    To: params.to,
    OnlyLatestPerCandidate: "false",
    PageNumber: String(params.pageNumber),
    PageSize: String(pageSize),
  });

  const result = await zvooveGet(`/temp-staffing-de/v3/candidates/changelog?${query.toString()}`);
  if (!result.success) {
    return { success: false, error: result.error };
  }

  const parsed = zvooveCandidateChangelogPageSchema.safeParse(result.data);
  if (!parsed.success) {
    return { success: false, error: zvooveError("invalid_response") };
  }

  return { success: true, page: parsed.data };
}
