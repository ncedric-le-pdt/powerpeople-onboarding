import "server-only";
import { zvooveGet } from "./http-client";
import { zvooveCandidateSchema, type ZvooveCandidate } from "./schemas/candidate";
import { type ZvooveError, zvooveError } from "./errors";

export type GetZvooveCandidateResult =
  | { success: true; candidate: ZvooveCandidate }
  | { success: false; error: ZvooveError };

/**
 * Fetches one candidate by its Zvoove resource identifier
 * (GET /temp-staffing-de/v3/candidates/{id}) and validates the response
 * against the READ/IMPORT-only candidate DTO (see schemas/candidate.ts
 * for exactly which fields, and why it must not be reused for a PUT).
 *
 * Pure read: never creates, updates, or deletes anything in Zvoove or
 * in PowerPeople's own database (applicants, applicant_profiles,
 * zvoove_links). A validation failure is reported as `invalid_response`
 * — never thrown, never treated as "not found."
 */
export async function getZvooveCandidate(resourceId: string): Promise<GetZvooveCandidateResult> {
  const result = await zvooveGet(`/temp-staffing-de/v3/candidates/${encodeURIComponent(resourceId)}`);

  if (!result.success) {
    return { success: false, error: result.error };
  }

  const parsed = zvooveCandidateSchema.safeParse(result.data);
  if (!parsed.success) {
    return { success: false, error: zvooveError("invalid_response") };
  }

  return { success: true, candidate: parsed.data };
}
