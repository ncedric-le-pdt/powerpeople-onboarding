import "server-only";
import { zvooveGet } from "./http-client";
import { zvooveCandidateListResponseSchema, type ZvooveCandidateListResponse } from "./schemas/candidate-list";
import { type ZvooveError, zvooveError } from "./errors";

export type GetZvooveCandidateListParams = {
  officeIds: number[];
  statuses: string[];
  /** Day-granularity only (format: date) — the endpoint has no finer precision. */
  createdAfter: string;
};

export type GetZvooveCandidateListResult =
  | { success: true; candidates: ZvooveCandidateListResponse }
  | { success: false; error: ZvooveError };

/**
 * Fetches GET /temp-staffing-de/v1/candidates, scoped by office and
 * status, with a rolling CreatedAfter date. This is the fast-discovery
 * path's ONLY discovery source — it never reads/writes the changelog's
 * own checkpoint or lease. Deliberately narrow: officeIds/statuses are
 * required, not optional, so a caller can never accidentally issue an
 * unscoped "all candidates" request.
 *
 * Pure read: never creates, updates, or deletes anything in Zvoove.
 */
export async function getZvooveCandidateList(
  params: GetZvooveCandidateListParams,
): Promise<GetZvooveCandidateListResult> {
  if (params.officeIds.length === 0) {
    return { success: false, error: zvooveError("configuration_error") };
  }

  const query = new URLSearchParams();
  for (const officeId of params.officeIds) {
    query.append("OfficeIds", String(officeId));
  }
  for (const status of params.statuses) {
    query.append("Statuses", status);
  }
  query.set("CreatedAfter", params.createdAfter);

  const result = await zvooveGet(`/temp-staffing-de/v1/candidates?${query.toString()}`);
  if (!result.success) {
    return { success: false, error: result.error };
  }

  const parsed = zvooveCandidateListResponseSchema.safeParse(result.data);
  if (!parsed.success) {
    return { success: false, error: zvooveError("invalid_response") };
  }

  return { success: true, candidates: parsed.data };
}
