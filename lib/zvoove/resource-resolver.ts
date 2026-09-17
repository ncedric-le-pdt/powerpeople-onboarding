import "server-only";
import { getZvooveCandidate } from "./candidate-service";
import { getZvooveEmployee } from "./employee-service";
import type { ZvooveError } from "./errors";
import type { ZvooveCandidate } from "./schemas/candidate";
import type { ZvooveEmployee } from "./schemas/employee";

export type ResolvedZvooveResource =
  | { found: true; resourceType: "candidate"; resourceId: string; officeId: number; candidate: ZvooveCandidate }
  | { found: true; resourceType: "employee"; resourceId: string; officeId: number; employee: ZvooveEmployee }
  | { found: false };

export type ResolveZvooveResourceResult =
  | { success: true; resource: ResolvedZvooveResource }
  | { success: false; error: ZvooveError };

/**
 * Given a Zvoove API resource id — the value the {id} path parameter on
 * both `GET /temp-staffing-de/v3/candidates/{id}` and
 * `GET /temp-staffing-de/v5/employees/{id}` actually takes — determines
 * whether it currently resolves to a candidate (Bewerber) or an
 * employee (Mitarbeiter). The two are mutually exclusive resources
 * sharing the same numeric id space as their lookup key (confirmed by
 * live testing: a candidate's employee lookup 404s, and vice versa).
 *
 * This function takes a resource id, NOT a Personalnummer, and proves
 * nothing about the relationship between the two. Neither
 * CandidateDetailsV3Response nor EmployeeV5Response exposes a separate
 * Personalnummer/personnelNumber field — the only identity either
 * response returns is `id`. Every tested record so far happens to show
 * Personalnummer == resource id, but that is observed evidence, not a
 * documented API contract, and T1 deliberately stores
 * `zvoove_links.personalnummer` (PowerPeople's stable business
 * identity) and `zvoove_links.zvoove_resource_id` (this API's identity)
 * as two separate, independently-updatable columns rather than
 * asserting their permanent equality. Discovering/validating a
 * Personalnummer → resource-id mapping — i.e. deciding what value to
 * pass as `resourceId` here in the first place — is an orchestration
 * concern for a later ticket, once the automatic-trigger mechanism
 * (T5) determines exactly how identity arrives; this resolver only
 * answers "what does this resource id currently resolve to," never
 * "which resource id does this Personalnummer belong to."
 *
 * Falls back to the employee lookup ONLY on a genuine candidate
 * `not_found` (HTTP 404). Every other candidate failure —
 * unauthorized, forbidden, rate_limited, timeout, network_error,
 * invalid_response, server_error, unexpected_status — means "the
 * candidate lookup itself failed," never "this isn't a candidate," and
 * is returned immediately without ever attempting the employee lookup.
 * If both candidate and employee genuinely 404, the result is a typed
 * `{ found: false }` — a legitimate outcome, not an error (mirrors T1's
 * zvoove_get_link_by_personalnummer treating absence as a successful
 * empty result, not a raised error).
 *
 * Pure read: never calls zvoove_update_link_resource or writes to any
 * table. Caching resource_type/zvoove_resource_id onto zvoove_links is
 * the job of whichever orchestration service eventually consumes this
 * resolver (a later ticket), not this function's.
 */
export async function resolveZvooveResource(resourceId: string): Promise<ResolveZvooveResourceResult> {
  const candidateResult = await getZvooveCandidate(resourceId);

  if (candidateResult.success) {
    return {
      success: true,
      resource: {
        found: true,
        resourceType: "candidate",
        resourceId: String(candidateResult.candidate.id),
        officeId: candidateResult.candidate.officeId,
        candidate: candidateResult.candidate,
      },
    };
  }

  if (candidateResult.error.code !== "not_found") {
    return { success: false, error: candidateResult.error };
  }

  const employeeResult = await getZvooveEmployee(resourceId);

  if (employeeResult.success) {
    return {
      success: true,
      resource: {
        found: true,
        resourceType: "employee",
        resourceId: String(employeeResult.employee.id),
        officeId: employeeResult.employee.officeId,
        employee: employeeResult.employee,
      },
    };
  }

  if (employeeResult.error.code !== "not_found") {
    return { success: false, error: employeeResult.error };
  }

  return { success: true, resource: { found: false } };
}
