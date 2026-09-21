import "server-only";
import type { ZvooveCandidateFull } from "./schemas/candidate-full";
import { updateCandidateV5RequestSchema, type UpdateCandidateV5Request } from "./schemas/candidate-update-request";
import { buildAddressRequest, canonicalizeCurrent, type CanonicalCurrentValues, type CanonicalTargets } from "./canonicalize";
import type { ExportErrorCode } from "./errors";

export type MapCandidateResult =
  | { success: true; request: UpdateCandidateV5Request; current: CanonicalCurrentValues }
  | { success: false; errorCode: ExportErrorCode };

function assignIfPresent(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== null && value !== undefined) {
    target[key] = value;
  }
}

/**
 * Explicit GET -> PUT preservation + PP overlay for the candidate
 * contract (Ticket T9.2), verified against the exhaustive 39-property
 * UpdateCandidateV5Request matrix. Never spreads `fresh` into the
 * request — every property is named individually, exactly once, either
 * preserved verbatim or overlaid. Built as a plain untyped record and
 * only cast to the strict request type after passing real Zod
 * validation below — this is deliberate: a value that doesn't actually
 * satisfy the contract (e.g. an unrecognized `gender` string) must fail
 * the WHOLE mapping closed (zvoove_validation_failed), never be
 * silently dropped as if PP simply had nothing to say about it.
 *
 * `userId` is never read from `fresh` and never appears anywhere in the
 * constructed request — authoritatively confirmed that omitting it
 * preserves the existing Zvoove value.
 *
 * `privacySettings` is mapped item-by-item only when every item's
 * `validTo` is present (UpdatePrivacySettingsItem.validTo is required +
 * non-nullable, but the response's own validTo is nullable) — if ANY
 * item cannot be losslessly represented, the entire top-level property
 * is omitted, never a partial array, never an invented date.
 */
export function mapCandidateToUpdateRequest(fresh: ZvooveCandidateFull, targets: CanonicalTargets): MapCandidateResult {
  const request: Record<string, unknown> = {
    officeId: fresh.officeId,
    firstName: fresh.firstName,
    lastName: fresh.lastName,
  };

  assignIfPresent(request, "middleName", fresh.middleName);
  assignIfPresent(request, "gender", fresh.gender);
  assignIfPresent(request, "candidateGuid", fresh.candidateGuid);
  assignIfPresent(request, "dispatcherId", fresh.dispatcherId);
  assignIfPresent(request, "citizenshipCountryCode", fresh.citizenshipCountryCode);
  assignIfPresent(request, "birthCountryCode", fresh.birthCountryCode);
  assignIfPresent(request, "jobName", fresh.jobName);
  assignIfPresent(request, "maritalStatus", fresh.maritalStatus);
  assignIfPresent(request, "birthName", fresh.birthName);
  assignIfPresent(request, "title", fresh.title);
  assignIfPresent(request, "letterSalutation", fresh.letterSalutation);
  assignIfPresent(request, "salutation", fresh.salutation);
  assignIfPresent(request, "noticePeriod", fresh.noticePeriod);
  assignIfPresent(request, "externalPayrollEmployeeNumber", fresh.externalPayrollEmployeeNumber);
  assignIfPresent(request, "entryDate", fresh.entryDate);
  assignIfPresent(request, "exitDate", fresh.exitDate);
  assignIfPresent(request, "endTrialPeriod", fresh.endTrialPeriod);
  assignIfPresent(request, "applicationDate", fresh.applicationDate);
  assignIfPresent(request, "expectedSalary", fresh.expectedSalary);
  assignIfPresent(request, "desiredMaxTravelDistance", fresh.desiredMaxTravelDistance);
  assignIfPresent(request, "unlimitedResidencePermit", fresh.unlimitedResidencePermit);
  assignIfPresent(request, "appliedAs", fresh.appliedAs);
  assignIfPresent(request, "bankKey", fresh.bankKey);
  assignIfPresent(request, "preferredLanguage", fresh.preferredLanguage);
  assignIfPresent(request, "careerHistory", fresh.careerHistory);

  if (fresh.sourceOfSupply) request.sourceOfSupply = fresh.sourceOfSupply;
  if (fresh.mobility) request.mobility = fresh.mobility;

  if (fresh.idDocument) {
    request.idDocument = {
      number: fresh.idDocument.number ?? undefined,
      issueDate: fresh.idDocument.issueDate ?? undefined,
      issuer: fresh.idDocument.issuer ?? undefined,
      validUntil: fresh.idDocument.validUntil ?? undefined,
    };
  }

  if (fresh.disabilities) {
    const d = fresh.disabilities;
    // validFrom/walkingDisability/visualImpairment/hearingImpairment/
    // severelyDisabled are required (non-nullable) on the update
    // contract — if the fresh response is somehow missing one, this
    // whole nested object cannot be losslessly represented, so it is
    // omitted rather than sent with an invented value.
    if (
      d.validFrom != null &&
      d.walkingDisability != null &&
      d.visualImpairment != null &&
      d.hearingImpairment != null &&
      d.severelyDisabled != null
    ) {
      request.disabilities = {
        validFrom: d.validFrom,
        validTo: d.validTo ?? undefined,
        walkingDisability: d.walkingDisability,
        visualImpairment: d.visualImpairment,
        hearingImpairment: d.hearingImpairment,
        degreeOfDisability: d.degreeOfDisability ?? undefined,
        disabilityEmploymentQuota: d.disabilityEmploymentQuota ?? undefined,
        severelyDisabled: d.severelyDisabled,
        certificateValidFrom: d.certificateValidFrom ?? undefined,
        certificateValidTo: d.certificateValidTo ?? undefined,
        certificateId: d.certificateId ?? undefined,
        issuingAuthority: d.issuingAuthority ?? undefined,
        placeOfAuthority: d.placeOfAuthority ?? undefined,
      };
    }
  }

  if (fresh.privacySettings && fresh.privacySettings.length > 0) {
    const allRepresentable = fresh.privacySettings.every((item) => item.validTo != null);
    if (allRepresentable) {
      request.privacySettings = fresh.privacySettings.map((item) => ({
        id: item.id,
        dbId: item.dbId,
        consent: item.consent ?? undefined,
        // Safe: allRepresentable already proved validTo is non-null for
        // every item in this array.
        validTo: item.validTo as string,
        operatorId: item.operatorId ?? undefined,
      }));
    }
    // else: entire property omitted — never a partial array, never an
    // invented validTo.
  }

  // PP-owned overlays (fallback: preserve fresh value when PP has
  // nothing to say).
  assignIfPresent(request, "birthDate", targets.birthDate ?? fresh.birthDate);
  assignIfPresent(request, "birthPlace", targets.birthPlace ?? fresh.birthPlace);
  assignIfPresent(request, "email", targets.email ?? fresh.email);
  assignIfPresent(request, "iban", targets.iban ?? fresh.iban);
  assignIfPresent(request, "workPermitDate", targets.workPermitDate ?? fresh.workPermitDate);

  const address = buildAddressRequest(fresh.address, targets.address);
  if (address) {
    request.address = address;
  }

  const parsed = updateCandidateV5RequestSchema.safeParse(request);
  if (!parsed.success) {
    return { success: false, errorCode: "zvoove_validation_failed" };
  }

  const current = canonicalizeCurrent({
    birthDate: fresh.birthDate,
    birthPlace: fresh.birthPlace,
    email: fresh.email,
    iban: fresh.iban,
    workPermitDate: fresh.workPermitDate,
    address: fresh.address
      ? {
          phone1: fresh.address.phone1,
          zipCode: fresh.address.zipCode,
          cityName: fresh.address.cityName,
          countryCode: fresh.address.countryCode,
          streetAddress: fresh.address.streetAddress,
        }
      : null,
  });

  return { success: true, request: parsed.data, current };
}
