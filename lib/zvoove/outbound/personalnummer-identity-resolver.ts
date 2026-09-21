import "server-only";
import { getZvooveCandidateFull, getZvooveEmployeeFull } from "./full-fetch";
import type { ZvooveCandidateFull } from "./schemas/candidate-full";
import type { ZvooveEmployeeFull } from "./schemas/employee-full";
import type { ExportErrorCode } from "./errors";

export type ResolvedExportIdentity =
  | { resolved: true; resourceType: "candidate"; resourceId: string; changed: boolean; candidate: ZvooveCandidateFull }
  | { resolved: true; resourceType: "employee"; resourceId: string; changed: boolean; employee: ZvooveEmployeeFull }
  | { resolved: false; errorCode: ExportErrorCode };

type FetchOutcome =
  | { success: true; resourceType: "candidate"; externalPayrollEmployeeNumber: number | null | undefined; candidate: ZvooveCandidateFull }
  | { success: true; resourceType: "employee"; externalPayrollEmployeeNumber: number | null | undefined; employee: ZvooveEmployeeFull }
  | { success: false; notFound: boolean };

async function fetchByType(resourceType: "candidate" | "employee", resourceId: string): Promise<FetchOutcome> {
  if (resourceType === "candidate") {
    const result = await getZvooveCandidateFull(resourceId);
    if (!result.success) {
      return { success: false, notFound: result.error.code === "not_found" };
    }
    return {
      success: true,
      resourceType: "candidate",
      externalPayrollEmployeeNumber: result.candidate.externalPayrollEmployeeNumber,
      candidate: result.candidate,
    };
  }

  const result = await getZvooveEmployeeFull(resourceId);
  if (!result.success) {
    return { success: false, notFound: result.error.code === "not_found" };
  }
  return {
    success: true,
    resourceType: "employee",
    externalPayrollEmployeeNumber: result.employee.externalPayrollEmployeeNumber,
    employee: result.employee,
  };
}

function toResolved(outcome: FetchOutcome & { success: true }, resourceId: string, changed: boolean): ResolvedExportIdentity {
  if (outcome.resourceType === "candidate") {
    return { resolved: true, resourceType: "candidate", resourceId, changed, candidate: outcome.candidate };
  }
  return { resolved: true, resourceType: "employee", resourceId, changed, employee: outcome.employee };
}

/**
 * Contract C (Ticket T9.2, final architecture gate) — the ONLY identity
 * resolution this export service performs. VERIFIES an already-known
 * resource id against the stored Personalnummer; it never DISCOVERS an
 * unknown resource id. No documented Zvoove endpoint (list, search,
 * filter, or changelog) exposes externalPayrollEmployeeNumber or
 * candidateGuid for correlation-based lookup — confirmed directly
 * against the OpenAPI contract, not assumed — so no such capability is
 * simulated here.
 *
 * The one fallback this function performs — trying the OTHER resource
 * type at the SAME numeric id after a genuine 404 — is not a guess: its
 * result is only ever trusted once that fetched resource's OWN
 * externalPayrollEmployeeNumber independently confirms the same
 * Personalnummer. A same-id fallback that resolves to a different
 * person, or 404s itself, is treated as a hard, un-guessable dead end
 * (zvoove_identity_reconciliation_required) — never papered over.
 *
 * Any error other than a genuine 404 on the PRIMARY lookup aborts
 * immediately, with the fallback never attempted — mirrors
 * resolveZvooveResource's own "404-only" fallback discipline exactly.
 */
export async function resolvePersonalnummerIdentity(
  personalnummer: string,
  storedResourceType: "candidate" | "employee",
  storedResourceId: string,
): Promise<ResolvedExportIdentity> {
  const primary = await fetchByType(storedResourceType, storedResourceId);

  if (primary.success) {
    const epn = primary.externalPayrollEmployeeNumber;
    if (epn !== null && epn !== undefined && String(epn) === personalnummer) {
      return toResolved(primary, storedResourceId, false);
    }
    return { resolved: false, errorCode: "personalnummer_mismatch" };
  }

  if (!primary.notFound) {
    return { resolved: false, errorCode: "zvoove_read_failed" };
  }

  const otherType: "candidate" | "employee" = storedResourceType === "candidate" ? "employee" : "candidate";
  const fallback = await fetchByType(otherType, storedResourceId);

  if (fallback.success) {
    const epn = fallback.externalPayrollEmployeeNumber;
    if (epn !== null && epn !== undefined && String(epn) === personalnummer) {
      return toResolved(fallback, storedResourceId, true);
    }
    return { resolved: false, errorCode: "personalnummer_mismatch_after_fallback" };
  }

  if (fallback.notFound) {
    // Neither resource type resolves at this id, and no discovery
    // mechanism exists to find where (or whether) the record now lives
    // under a different id. This is the honest, un-guessable dead end —
    // remedied only by an out-of-band, manually-verified correction via
    // the existing zvoove_update_link_resource (T1), never by this
    // service.
    return { resolved: false, errorCode: "zvoove_identity_reconciliation_required" };
  }

  return { resolved: false, errorCode: "zvoove_read_failed" };
}
