import "server-only";
import { acquireExportClaim, reconcileExportLink, finalizeExportAttempt, type AcquiredExportClaim } from "./export-claim-rpc";
import { fetchPpExportFields } from "./pp-fields";
import { buildCanonicalTargets, canonicalizeCurrent, targetsAlreadyCurrent, type CanonicalTargets } from "./canonicalize";
import { resolvePersonalnummerIdentity } from "./personalnummer-identity-resolver";
import { getZvooveCandidateFull, getZvooveEmployeeFull } from "./full-fetch";
import { mapCandidateToUpdateRequest } from "./candidate-mapping";
import { mapEmployeeToUpdateRequest } from "./employee-mapping";
import { zvoovePut } from "../http-client";
import { runDocumentExportPhase } from "./document-export-service";
import type { DocumentExportIssue, ExportErrorCode, ExportFieldName, ExportOutcome } from "./errors";

/**
 * The full structured Zvoove export sequence (Ticket T9.2), locked by
 * the approved architecture:
 *
 *   acquire T9.1 claim -> read PP fields -> resolve live identity from
 *   Personalnummer (VERIFY, never discover) -> reconcile under the
 *   active claim if a same-id type transition is conclusively confirmed
 *   -> explicit preservation + overlay mapping -> no-op check -> PUT
 *   only if needed -> fresh verification GET -> finalize exactly once.
 *
 * Authorization (Office session, branch, export_ready eligibility) is
 * already fully enforced inside zvoove_export_acquire_claim itself —
 * this function trusts `officeBranch`/`officeUserId` exactly as every
 * other Office-facing service in this project trusts its caller
 * (ultimately verifyOfficeSession()), and performs no separate check of
 * its own.
 */
export async function exportApplicantToZvoove(
  applicantId: string,
  officeBranch: string,
  officeUserId: string,
): Promise<ExportOutcome> {
  const acquireResult = await acquireExportClaim(applicantId, officeBranch, officeUserId);

  if (acquireResult.outcome === "concurrent_export") {
    return { status: "concurrent_export" };
  }
  if (acquireResult.outcome === "denied") {
    return { status: "claim_denied", errorCode: acquireResult.errorCode };
  }

  try {
    return await runClaimedExport(acquireResult.claim);
  } catch (err) {
    console.error("zvoove_export_unexpected_error", { message: err instanceof Error ? err.name : "UNKNOWN" });
    return finalize(acquireResult.claim.claimToken, { status: "failed", errorCode: "unexpected_error" }, []);
  }
}

async function runClaimedExport(claim: AcquiredExportClaim): Promise<ExportOutcome> {
  const ppFields = await fetchPpExportFields(claim.applicantId);
  if (!ppFields) {
    return finalize(claim.claimToken, { status: "failed", errorCode: "unexpected_error" }, []);
  }

  const targetsResult = buildCanonicalTargets(ppFields);
  if (!targetsResult.success) {
    return finalize(claim.claimToken, { status: "failed", errorCode: targetsResult.errorCode }, []);
  }

  const identity = await resolvePersonalnummerIdentity(
    claim.personalnummer,
    claim.resourceType,
    claim.zvooveResourceId ?? "",
    claim.personalnummerSource,
  );

  if (!identity.resolved) {
    return finalize(claim.claimToken, { status: "failed", errorCode: identity.errorCode }, []);
  }

  const resolvedResourceType = identity.resourceType;
  const resolvedResourceId = identity.resourceId;

  if (identity.changed) {
    const reconcile = await reconcileExportLink(claim.applicantId, claim.claimToken, resolvedResourceType, resolvedResourceId);
    if (!reconcile.reconciled) {
      // Reconciliation itself failed — no PUT. Identity truth is not
      // rolled back merely because this attempt cannot proceed; a later
      // attempt will simply re-resolve and try reconciliation again.
      return finalize(
        claim.claimToken,
        { status: "failed", errorCode: "zvoove_link_reconciliation_failed" },
        [],
        resolvedResourceType,
        resolvedResourceId,
      );
    }
  }

  // workPermitDate applies to the candidate contract only — never
  // compared, never sent, never counted as attempted for an employee,
  // regardless of whether PP happens to have a value on file.
  const { targets, fieldNames } = scopeTargetsToResourceType(targetsResult.targets, targetsResult.fieldNames, resolvedResourceType);

  const mapped =
    resolvedResourceType === "candidate"
      ? mapCandidateToUpdateRequest(identity.candidate, targets)
      : mapEmployeeToUpdateRequest(identity.employee, targets);

  if (!mapped.success) {
    return finalize(claim.claimToken, { status: "failed", errorCode: mapped.errorCode }, [], resolvedResourceType, resolvedResourceId);
  }

  if (targetsAlreadyCurrent(targets, mapped.current)) {
    return finalizeStructuredSuccess(claim, "already_current", [], resolvedResourceType, resolvedResourceId);
  }

  const path =
    resolvedResourceType === "candidate"
      ? `/temp-staffing-de/v5/candidates/${encodeURIComponent(resolvedResourceId)}`
      : `/temp-staffing-de/v3/employees/${encodeURIComponent(resolvedResourceId)}`;

  const putResult = await zvoovePut(path, mapped.request);
  if (!putResult.success) {
    return finalize(claim.claimToken, { status: "failed", errorCode: "zvoove_write_failed" }, fieldNames, resolvedResourceType, resolvedResourceId);
  }

  let verifiedCurrent;
  if (resolvedResourceType === "candidate") {
    const verifyResult = await getZvooveCandidateFull(resolvedResourceId);
    if (!verifyResult.success) {
      // The PUT already happened — this is an honestly-uncertain
      // outcome, never silently treated as success.
      return finalize(
        claim.claimToken,
        { status: "failed", errorCode: "zvoove_verification_failed" },
        fieldNames,
        resolvedResourceType,
        resolvedResourceId,
      );
    }
    const verified = verifyResult.candidate;
    verifiedCurrent = canonicalizeCurrent({
      birthDate: verified.birthDate,
      birthPlace: verified.birthPlace,
      email: verified.email,
      iban: verified.iban,
      workPermitDate: verified.workPermitDate,
      address: verified.address
        ? {
            phone1: verified.address.phone1,
            zipCode: verified.address.zipCode,
            cityName: verified.address.cityName,
            countryCode: verified.address.countryCode,
            streetAddress: verified.address.streetAddress,
          }
        : null,
    });
  } else {
    const verifyResult = await getZvooveEmployeeFull(resolvedResourceId);
    if (!verifyResult.success) {
      return finalize(
        claim.claimToken,
        { status: "failed", errorCode: "zvoove_verification_failed" },
        fieldNames,
        resolvedResourceType,
        resolvedResourceId,
      );
    }
    const verified = verifyResult.employee;
    verifiedCurrent = canonicalizeCurrent({
      birthDate: verified.birthDate,
      birthPlace: verified.birthPlace,
      email: verified.email,
      iban: verified.iban,
      address: verified.address
        ? {
            phone1: verified.address.phone1,
            zipCode: verified.address.zipCode,
            cityName: verified.address.cityName,
            countryCode: verified.address.countryCode,
            streetAddress: verified.address.streetAddress,
          }
        : null,
    });
  }

  const verifiedMatches = targetsAlreadyCurrent(targets, verifiedCurrent);

  if (verifiedMatches) {
    return finalizeStructuredSuccess(claim, "success", fieldNames, resolvedResourceType, resolvedResourceId);
  }

  return finalize(
    claim.claimToken,
    { status: "verification_failed", attemptedFields: fieldNames },
    fieldNames,
    resolvedResourceType,
    resolvedResourceId,
  );
}

function scopeTargetsToResourceType(
  targets: CanonicalTargets,
  fieldNames: ExportFieldName[],
  resourceType: "candidate" | "employee",
): { targets: CanonicalTargets; fieldNames: ExportFieldName[] } {
  if (resourceType === "candidate") {
    return { targets, fieldNames };
  }
  const scopedTargets: CanonicalTargets = {
    birthDate: targets.birthDate,
    birthPlace: targets.birthPlace,
    email: targets.email,
    iban: targets.iban,
    address: targets.address,
  };
  return {
    targets: scopedTargets,
    fieldNames: fieldNames.filter((name) => name !== "workPermitDate"),
  };
}

type FinalizeOutcome =
  | { status: "failed"; errorCode: ExportErrorCode }
  | { status: "already_current" }
  | { status: "success"; attemptedFields: ExportFieldName[] }
  | { status: "partial_success"; attemptedFields: ExportFieldName[]; documentIssues: DocumentExportIssue[] }
  | { status: "verification_failed"; attemptedFields: ExportFieldName[] };

/**
 * Ticket T11 — runs the document-export phase after a confirmed
 * structured success/already_current outcome, then finalizes exactly
 * once with the combined result. A clear document phase finalizes with
 * the structured outcome unchanged (so a genuinely document-free
 * applicant, or one whose documents were already exported on a prior
 * attempt, still reaches 'exported' exactly as before this ticket); any
 * document issue (or an inability to even read document state) instead
 * finalizes as 'partial_success' — never 'success'/'already_current' —
 * so zvoove_export_finalize_attempt's own exported-transition gate can
 * never fire while a document outcome is unresolved.
 */
async function finalizeStructuredSuccess(
  claim: AcquiredExportClaim,
  structuredStatus: "success" | "already_current",
  attemptedFields: ExportFieldName[],
  resolvedResourceType: "candidate" | "employee",
  resolvedResourceId: string,
): Promise<ExportOutcome> {
  const documentPhase = await runDocumentExportPhase({
    claimToken: claim.claimToken,
    applicantId: claim.applicantId,
    officeBranch: claim.branch,
    resolvedResourceType,
    resolvedResourceId,
  });

  if (documentPhase.outcome === "clear") {
    return finalize(
      claim.claimToken,
      structuredStatus === "success" ? { status: "success", attemptedFields } : { status: "already_current" },
      attemptedFields,
      resolvedResourceType,
      resolvedResourceId,
    );
  }

  const documentIssues = documentPhase.outcome === "issues" ? documentPhase.issues : [];
  return finalize(
    claim.claimToken,
    { status: "partial_success", attemptedFields, documentIssues },
    attemptedFields,
    resolvedResourceType,
    resolvedResourceId,
  );
}

async function finalize(
  claimToken: string,
  outcome: FinalizeOutcome,
  attemptedFields: ExportFieldName[],
  resolvedResourceType?: "candidate" | "employee",
  resolvedResourceId?: string,
): Promise<ExportOutcome> {
  const result = await finalizeExportAttempt({
    claimToken,
    status: outcome.status,
    errorCode: outcome.status === "failed" ? outcome.errorCode : undefined,
    attemptedFields,
    resolvedResourceType,
    resolvedResourceId,
  });

  const finalizeFailed = !result.finalized;

  if (outcome.status === "failed") {
    return { status: "failed", errorCode: outcome.errorCode, finalizeFailed };
  }
  if (outcome.status === "already_current") {
    return { status: "already_current", finalizeFailed };
  }
  if (outcome.status === "success") {
    return { status: "success", attemptedFields: outcome.attemptedFields, finalizeFailed };
  }
  if (outcome.status === "partial_success") {
    return { status: "partial_success", attemptedFields: outcome.attemptedFields, documentIssues: outcome.documentIssues, finalizeFailed };
  }
  return { status: "verification_failed", attemptedFields: outcome.attemptedFields, finalizeFailed };
}
