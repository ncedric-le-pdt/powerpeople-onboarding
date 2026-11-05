import "server-only";
import {
  getZvooveCandidateFull,
  getZvooveCandidateIdentityCore,
  getZvooveEmployeeFull,
  getZvooveEmployeeIdentityCore,
} from "./full-fetch";
import type { ZvooveCandidateFull } from "./schemas/candidate-full";
import type { ZvooveEmployeeFull } from "./schemas/employee-full";
import type { ExportErrorCode } from "./errors";
import type { PersonalnummerSource } from "../personalnummer-source";
import {
  buildIdentityReadDiagnostic,
  registerIdentityReadFailure,
  type IdentityReadDiagnostic,
  type IdentityReadStage,
} from "./identity-read-diagnostic";

export type ResolvedExportIdentity =
  | { resolved: true; resourceType: "candidate"; resourceId: string; changed: boolean; candidate: ZvooveCandidateFull }
  | { resolved: true; resourceType: "employee"; resourceId: string; changed: boolean; employee: ZvooveEmployeeFull }
  | { resolved: false; errorCode: ExportErrorCode };

type FetchOutcome =
  | { success: true; resourceType: "candidate"; liveId: number; externalPayrollEmployeeNumber: number | null | undefined; candidate: ZvooveCandidateFull }
  | { success: true; resourceType: "employee"; liveId: number; externalPayrollEmployeeNumber: number | null | undefined; employee: ZvooveEmployeeFull }
  | { success: false; notFound: boolean; diagnostic: IdentityReadDiagnostic };

// Outcome of an identity-only read: no profile object, just what the
// Personalnummer match needs.
type CoreOutcome =
  | { success: true; resourceType: "candidate" | "employee"; liveId: number; externalPayrollEmployeeNumber: number | null | undefined }
  | { success: false; notFound: boolean; diagnostic: IdentityReadDiagnostic };

type IdentityOutcome = { success: true; resourceType: "candidate" | "employee"; liveId: number; externalPayrollEmployeeNumber: number | null | undefined };

async function fetchByType(
  resourceType: "candidate" | "employee",
  resourceId: string,
  stage: IdentityReadStage,
): Promise<FetchOutcome> {
  if (resourceType === "candidate") {
    const result = await getZvooveCandidateFull(resourceId);
    if (!result.success) {
      return {
        success: false,
        notFound: result.error.code === "not_found",
        diagnostic: buildIdentityReadDiagnostic("candidate_get", stage, result.error),
      };
    }
    return {
      success: true,
      resourceType: "candidate",
      liveId: result.candidate.id,
      externalPayrollEmployeeNumber: result.candidate.externalPayrollEmployeeNumber,
      candidate: result.candidate,
    };
  }

  const result = await getZvooveEmployeeFull(resourceId);
  if (!result.success) {
    return {
      success: false,
      notFound: result.error.code === "not_found",
      diagnostic: buildIdentityReadDiagnostic("employee_get", stage, result.error),
    };
  }
  return {
    success: true,
    resourceType: "employee",
    liveId: result.employee.id,
    externalPayrollEmployeeNumber: result.employee.externalPayrollEmployeeNumber,
    employee: result.employee,
  };
}

// The unchanged `zvoove_read_failed` result; the underlying cause is only
// registered for the caller to log (identity-read-diagnostic.ts), never
// added to the returned value.
function readFailed(diagnostic: IdentityReadDiagnostic): { resolved: false; errorCode: ExportErrorCode } {
  // A body that arrived but did not fit the schema is a different problem
  // (zvoove changed its format) from an unreachable zvoove: Office is told which.
  const errorCode: ExportErrorCode = diagnostic.responseFailure === "schema_validation_failed" ? "zvoove_response_incompatible" : "zvoove_read_failed";
  const result: { resolved: false; errorCode: ExportErrorCode } = { resolved: false, errorCode };
  registerIdentityReadFailure(result, diagnostic);
  return result;
}

async function fetchCoreByType(
  resourceType: "candidate" | "employee",
  resourceId: string,
  stage: IdentityReadStage,
): Promise<CoreOutcome> {
  const operation = resourceType === "candidate" ? "candidate_get" : "employee_get";
  const result =
    resourceType === "candidate" ? await getZvooveCandidateIdentityCore(resourceId) : await getZvooveEmployeeIdentityCore(resourceId);
  if (!result.success) {
    return {
      success: false,
      notFound: result.error.code === "not_found",
      diagnostic: buildIdentityReadDiagnostic(operation, stage, result.error),
    };
  }
  return {
    success: true,
    resourceType,
    liveId: result.identity.id,
    externalPayrollEmployeeNumber: result.identity.externalPayrollEmployeeNumber,
  };
}

function toResolved(outcome: FetchOutcome & { success: true }, resourceId: string, changed: boolean): ResolvedExportIdentity {
  if (outcome.resourceType === "candidate") {
    return { resolved: true, resourceType: "candidate", resourceId, changed, candidate: outcome.candidate };
  }
  return { resolved: true, resourceType: "employee", resourceId, changed, employee: outcome.employee };
}

/**
 * Provenance-aware Personalnummer match (Ticket 1). For
 * "external_payroll_employee_number" (legacy/default), behavior is
 * byte-for-byte identical to before this ticket. For "candidate_id" —
 * the Cockpit -> Transfer -> Applicant workflow — the live resource's
 * own `id` is the field that must match, never
 * externalPayrollEmployeeNumber (which may still be null/unrelated at
 * that stage). Both branches VERIFY an already-known resource id
 * against a stored value; neither ever discovers or guesses one.
 */
function matchesPersonalnummer(
  outcome: IdentityOutcome,
  personalnummer: string,
  personalnummerSource: PersonalnummerSource,
): boolean {
  if (personalnummerSource === "candidate_id") {
    return String(outcome.liveId) === personalnummer;
  }
  const epn = outcome.externalPayrollEmployeeNumber;
  return epn !== null && epn !== undefined && String(epn) === personalnummer;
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
 *
 * `personalnummerSource` defaults to "external_payroll_employee_number"
 * so every existing caller (and every existing test) keeps today's
 * exact behavior without passing it — see matchesPersonalnummer above
 * for the one thing that changes when it's "candidate_id" instead.
 */
export async function resolvePersonalnummerIdentity(
  personalnummer: string,
  storedResourceType: "candidate" | "employee",
  storedResourceId: string,
  personalnummerSource: PersonalnummerSource = "external_payroll_employee_number",
): Promise<ResolvedExportIdentity> {
  const primary = await fetchByType(storedResourceType, storedResourceId, "primary");

  if (primary.success) {
    if (matchesPersonalnummer(primary, personalnummer, personalnummerSource)) {
      return toResolved(primary, storedResourceId, false);
    }
    return { resolved: false, errorCode: "personalnummer_mismatch" };
  }

  if (!primary.notFound) {
    return readFailed(primary.diagnostic);
  }

  const otherType: "candidate" | "employee" = storedResourceType === "candidate" ? "employee" : "candidate";
  const fallback = await fetchByType(otherType, storedResourceId, "fallback");

  if (fallback.success) {
    if (matchesPersonalnummer(fallback, personalnummer, personalnummerSource)) {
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

  return readFailed(fallback.diagnostic);
}

export type ResolvedDocumentIdentity =
  | { resolved: true; resourceType: "candidate" | "employee"; resourceId: string; changed: boolean }
  | { resolved: false; errorCode: ExportErrorCode };

/**
 * Same verification and 404-only same-id fallback as
 * resolvePersonalnummerIdentity, but reads only the identity core of the
 * resource (schemas/identity-core.ts). For the document phases, which need
 * the verified resource type and id and nothing from the profile; unrelated
 * optional zvoove fields can therefore not fail the read. The identity
 * itself (resource id, Personalnummer match, mismatch codes) is checked
 * exactly as in the full resolver.
 */
export async function resolvePersonalnummerIdentityCore(
  personalnummer: string,
  storedResourceType: "candidate" | "employee",
  storedResourceId: string,
  personalnummerSource: PersonalnummerSource = "external_payroll_employee_number",
): Promise<ResolvedDocumentIdentity> {
  const primary = await fetchCoreByType(storedResourceType, storedResourceId, "primary");

  if (primary.success) {
    if (matchesPersonalnummer(primary, personalnummer, personalnummerSource)) {
      return { resolved: true, resourceType: primary.resourceType, resourceId: storedResourceId, changed: false };
    }
    return { resolved: false, errorCode: "personalnummer_mismatch" };
  }

  if (!primary.notFound) {
    return readFailed(primary.diagnostic);
  }

  const otherType: "candidate" | "employee" = storedResourceType === "candidate" ? "employee" : "candidate";
  const fallback = await fetchCoreByType(otherType, storedResourceId, "fallback");

  if (fallback.success) {
    if (matchesPersonalnummer(fallback, personalnummer, personalnummerSource)) {
      return { resolved: true, resourceType: fallback.resourceType, resourceId: storedResourceId, changed: true };
    }
    return { resolved: false, errorCode: "personalnummer_mismatch_after_fallback" };
  }

  if (fallback.notFound) {
    return { resolved: false, errorCode: "zvoove_identity_reconciliation_required" };
  }

  return readFailed(fallback.diagnostic);
}
