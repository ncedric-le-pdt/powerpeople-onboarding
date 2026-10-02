import "server-only";
import type { ZvooveEmployeeFull } from "./schemas/employee-full";
import { updateEmployeeV3RequestSchema, type UpdateEmployeeV3Request } from "./schemas/employee-update-request";
import { buildAddressRequest, employeeCurrentValues, type CanonicalCurrentValues, type CanonicalTargets } from "./canonicalize";
import type { ExportErrorCode } from "./errors";

export type MapEmployeeResult =
  | { success: true; request: UpdateEmployeeV3Request; current: CanonicalCurrentValues }
  | { success: false; errorCode: ExportErrorCode };

function assignIfPresent(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== null && value !== undefined) {
    target[key] = value;
  }
}

/**
 * Explicit GET -> PUT preservation + PP overlay for the employee
 * contract (Ticket T9.2), verified against the exhaustive 26-property
 * UpdateEmployeeV3Request matrix. `officeId`, `firstName`, `lastName`,
 * `gender`, `unlimitedResidencePermit` are required by the contract;
 * all but `gender` are not PP-owned and always sourced from `fresh`. `userId` and
 * `dataProtectionConsentValidUntil` are never read and never appear in
 * the constructed request (both authoritatively confirmed safe to
 * omit). `workPermitDate` does not exist on this contract at all and is
 * never referenced here — see mapCandidateToUpdateRequest for the
 * candidate-only equivalent.
 */
export function mapEmployeeToUpdateRequest(fresh: ZvooveEmployeeFull, targets: CanonicalTargets): MapEmployeeResult {
  // gender is required by the contract and PP-owned only when PP has a
  // proven mapping (targets.gender) — otherwise the fresh value is
  // preserved, exactly like every other PP-owned overlay below.
  const gender = targets.gender ?? fresh.gender;
  if (fresh.firstName == null || fresh.lastName == null || gender == null || fresh.unlimitedResidencePermit == null) {
    // These four are required by the update contract — if neither PP nor
    // the fresh GET provides them, no valid request can be constructed at
    // all. Fail closed rather than invent a value.
    return { success: false, errorCode: "zvoove_mapping_failed" };
  }

  const request: Record<string, unknown> = {
    officeId: fresh.officeId,
    firstName: fresh.firstName,
    lastName: fresh.lastName,
    gender,
    unlimitedResidencePermit: fresh.unlimitedResidencePermit,
  };

  assignIfPresent(request, "candidateGuid", fresh.candidateGuid);
  assignIfPresent(request, "status", fresh.status);
  assignIfPresent(request, "jobName", fresh.jobName);
  assignIfPresent(request, "birthName", fresh.birthName);
  assignIfPresent(request, "title", fresh.title);
  assignIfPresent(request, "letterSalutation", fresh.letterSalutation);
  assignIfPresent(request, "dispatcherId", fresh.dispatcherId);
  assignIfPresent(request, "externalPayrollEmployeeNumber", fresh.externalPayrollEmployeeNumber);
  assignIfPresent(request, "entryDate", fresh.entryDate);
  assignIfPresent(request, "endTrialPeriod", fresh.endTrialPeriod);

  // PP-owned overlays (fallback: preserve fresh value when PP has
  // nothing to say). No workPermitDate — not part of this contract.
  assignIfPresent(request, "birthDate", targets.birthDate ?? fresh.birthDate);
  assignIfPresent(request, "birthPlace", targets.birthPlace ?? fresh.birthPlace);
  assignIfPresent(request, "email", targets.email ?? fresh.email);
  assignIfPresent(request, "iban", targets.iban ?? fresh.iban);
  assignIfPresent(request, "birthCountryCode", targets.birthCountryCode ?? fresh.birthCountryCode);
  assignIfPresent(request, "citizenshipCountryCode", targets.citizenshipCountryCode ?? fresh.citizenshipCountryCode);
  assignIfPresent(request, "salutation", targets.salutation ?? fresh.salutation);
  assignIfPresent(request, "maritalStatus", targets.maritalStatus ?? fresh.maritalStatus);

  const address = buildAddressRequest(fresh.address, targets.address);
  if (address) {
    request.address = address;
  }

  const parsed = updateEmployeeV3RequestSchema.safeParse(request);
  if (!parsed.success) {
    return { success: false, errorCode: "zvoove_validation_failed" };
  }

  return { success: true, request: parsed.data, current: employeeCurrentValues(fresh) };
}
