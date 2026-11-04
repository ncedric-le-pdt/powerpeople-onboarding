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
import type { ApplicantIdentityNames } from "./applicant-identity-names";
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
  | { success: true; resourceType: "candidate" | "employee"; liveId: number; externalPayrollEmployeeNumber: number | null | undefined; firstName?: string | null; lastName?: string | null }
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
    firstName: result.identity.firstName,
    lastName: result.identity.lastName,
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

type PersonalnummerVerdict = "match" | "conflict" | "inconclusive";

/**
 * Three-way Personalnummer verdict for the document phases. Only a live
 * record that carries NO Personalnummer is "inconclusive" (and so eligible for
 * the name-assisted check); a Personalnummer that is present and different is
 * a "conflict" that no name may override. For "candidate_id" the live id is
 * always present, so it is only ever "match" or "conflict".
 */
function personalnummerVerdict(
  outcome: IdentityOutcome,
  personalnummer: string,
  personalnummerSource: PersonalnummerSource,
): PersonalnummerVerdict {
  if (matchesPersonalnummer(outcome, personalnummer, personalnummerSource)) {
    return "match";
  }
  if (personalnummerSource === "external_payroll_employee_number") {
    const epn = outcome.externalPayrollEmployeeNumber;
    if (epn === null || epn === undefined) {
      return "inconclusive";
    }
  }
  return "conflict";
}

function normalizeName(value: string | null | undefined): string {
  return (value ?? "").normalize("NFC").trim().replace(/\s+/g, " ").toLocaleLowerCase("de-DE");
}

// Both names must be present and equal after trimming / case folding. A single
// matching part (or an empty name on either side) is never enough.
function namesMatch(live: { firstName?: string | null; lastName?: string | null }, applicant: ApplicantIdentityNames | null): boolean {
  if (!applicant) {
    return false;
  }
  const liveFirst = normalizeName(live.firstName);
  const liveLast = normalizeName(live.lastName);
  const applicantFirst = normalizeName(applicant.firstName);
  const applicantLast = normalizeName(applicant.lastName);
  return liveFirst !== "" && liveLast !== "" && liveFirst === applicantFirst && liveLast === applicantLast;
}

async function namesConfirm(
  live: { firstName?: string | null; lastName?: string | null },
  loadNames: (() => Promise<ApplicantIdentityNames | null>) | undefined,
): Promise<boolean> {
  if (!loadNames) {
    return false;
  }
  try {
    return namesMatch(live, await loadNames());
  } catch {
    return false;
  }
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
 *
 * Personalnummer-first: a matching Personalnummer is sufficient. A present,
 * different Personalnummer is a conflict no name can override. A record with no
 * Personalnummer is never verified, and a name match never authorizes an
 * export: it is blocked as `personalnummer_name_match_unconfirmed` (names
 * agree, needs explicit Office verification) or `personalnummer_unverified`
 * (names differ or are unavailable). `loadApplicantNames` is called lazily and
 * only to tell those two apart.
 */
export async function resolvePersonalnummerIdentityCore(
  personalnummer: string,
  storedResourceType: "candidate" | "employee",
  storedResourceId: string,
  personalnummerSource: PersonalnummerSource = "external_payroll_employee_number",
  loadApplicantNames?: () => Promise<ApplicantIdentityNames | null>,
): Promise<ResolvedDocumentIdentity> {
  const primary = await fetchCoreByType(storedResourceType, storedResourceId, "primary");

  if (primary.success) {
    const verdict = personalnummerVerdict(primary, personalnummer, personalnummerSource);
    if (verdict === "match") {
      return { resolved: true, resourceType: primary.resourceType, resourceId: storedResourceId, changed: false };
    }
    if (verdict === "conflict") {
      return { resolved: false, errorCode: "personalnummer_mismatch" };
    }
    // The stored record carries no Personalnummer, so nothing verifies it and
    // the export is blocked either way. The names only decide which Office
    // message applies; they never authorize anything.
    if (await namesConfirm(primary, loadApplicantNames)) {
      return { resolved: false, errorCode: "personalnummer_name_match_unconfirmed" };
    }
    return { resolved: false, errorCode: "personalnummer_unverified" };
  }

  if (!primary.notFound) {
    return readFailed(primary.diagnostic);
  }

  const otherType: "candidate" | "employee" = storedResourceType === "candidate" ? "employee" : "candidate";
  const fallback = await fetchCoreByType(otherType, storedResourceId, "fallback");

  if (fallback.success) {
    const verdict = personalnummerVerdict(fallback, personalnummer, personalnummerSource);
    if (verdict === "match") {
      return { resolved: true, resourceType: fallback.resourceType, resourceId: storedResourceId, changed: true };
    }
    // The same-id other-type read is itself a guess, so it needs a conclusive
    // Personalnummer: a name alone never moves the link to another resource.
    return { resolved: false, errorCode: verdict === "conflict" ? "personalnummer_mismatch_after_fallback" : "personalnummer_unverified" };
  }

  if (fallback.notFound) {
    return { resolved: false, errorCode: "zvoove_identity_reconciliation_required" };
  }

  return readFailed(fallback.diagnostic);
}
