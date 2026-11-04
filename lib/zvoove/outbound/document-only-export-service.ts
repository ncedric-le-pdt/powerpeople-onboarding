import "server-only";
import { acquireExportClaim, reconcileExportLink, finalizeExportAttempt } from "./export-claim-rpc";
import { resolvePersonalnummerIdentityCore } from "./personalnummer-identity-resolver";
import { loadApplicantIdentityNames } from "./applicant-identity-names";
import { logIdentityReadFailure } from "./identity-read-diagnostic";
import { runDocumentExportPhase } from "./document-export-service";
import type { DocumentExportIssue, DocumentExportStateEntry, ExportErrorCode } from "./errors";

/**
 * Outcome of a documents-only export. `completed` means every document
 * this run looked at is now exported (which includes "nothing new to
 * send", see newlyExportedCount); `incomplete` means at least one
 * document failed or needs reconciliation.
 */
export type DocumentsOnlyExportOutcome =
  | { status: "concurrent_export" }
  | { status: "claim_denied"; errorCode: ExportErrorCode }
  | { status: "failed"; errorCode: ExportErrorCode; finalizeFailed?: boolean }
  | { status: "completed"; newlyExportedCount: number; documentStates: DocumentExportStateEntry[]; finalizeFailed?: boolean }
  | {
      status: "incomplete";
      newlyExportedCount: number;
      documentIssues: DocumentExportIssue[];
      documentStates: DocumentExportStateEntry[];
      finalizeFailed?: boolean;
    };

/**
 * Later document transfer for an already exported applicant. Reuses the
 * exact same building blocks as the full export — the per-applicant claim
 * (scope 'documents_only', so it cannot run concurrently with a full
 * export and requires workflow 'exported'), the same Personalnummer
 * identity verification, and the same document-export phase with its
 * per-document idempotency — but never reads, maps, compares or writes
 * profile fields, and its finalize (scope 'documents_only') can never
 * change the applicant workflow.
 *
 * Authorization (Office session, branch, workflow state) is enforced
 * inside zvoove_export_acquire_claim; this function trusts officeBranch/
 * officeUserId exactly like exportApplicantToZvoove does.
 *
 * Never throws: an internal exception after the claim was acquired is
 * converted to a finalized 'failed'/unexpected_error, so the claim is
 * always released.
 */
export async function exportDocumentsForApplicant(
  applicantId: string,
  officeBranch: string,
  officeUserId: string,
): Promise<DocumentsOnlyExportOutcome> {
  const acquired = await acquireExportClaim(applicantId, officeBranch, officeUserId, "documents_only");

  if (acquired.outcome === "concurrent_export") {
    return { status: "concurrent_export" };
  }
  if (acquired.outcome === "denied") {
    return { status: "claim_denied", errorCode: acquired.errorCode };
  }

  const claim = acquired.claim;

  try {
    const identity = await resolvePersonalnummerIdentityCore(
      claim.personalnummer,
      claim.resourceType,
      claim.zvooveResourceId ?? "",
      claim.personalnummerSource,
      () => loadApplicantIdentityNames(claim.applicantId),
    );

    if (!identity.resolved) {
      logIdentityReadFailure(identity, claim.attemptId);
      return await finalizeFailed(claim.claimToken, identity.errorCode);
    }

    if (identity.changed) {
      const reconcile = await reconcileExportLink(claim.applicantId, claim.claimToken, identity.resourceType, identity.resourceId);
      if (!reconcile.reconciled) {
        return await finalizeFailed(claim.claimToken, "zvoove_link_reconciliation_failed", identity.resourceType, identity.resourceId);
      }
    }

    const phase = await runDocumentExportPhase({
      claimToken: claim.claimToken,
      applicantId: claim.applicantId,
      officeBranch: claim.branch,
      resolvedResourceType: identity.resourceType,
      resolvedResourceId: identity.resourceId,
      claimAcquiredAtMs: claim.acquiredAtMs,
      attemptId: claim.attemptId,
    });

    if (phase.outcome === "phase_error") {
      return await finalizeFailed(claim.claimToken, "unexpected_error", identity.resourceType, identity.resourceId);
    }

    const issues = phase.outcome === "issues" ? phase.issues : [];
    const result = await finalizeExportAttempt({
      claimToken: claim.claimToken,
      status: issues.length > 0 ? "partial_success" : "success",
      attemptedFields: [],
      resolvedResourceType: identity.resourceType,
      resolvedResourceId: identity.resourceId,
    });
    const finalizeFailedFlag = result.finalized ? {} : { finalizeFailed: true };

    if (issues.length > 0) {
      return {
        status: "incomplete",
        newlyExportedCount: phase.newlyExportedCount,
        documentIssues: issues,
        documentStates: phase.states,
        ...finalizeFailedFlag,
      };
    }
    return { status: "completed", newlyExportedCount: phase.newlyExportedCount, documentStates: phase.states, ...finalizeFailedFlag };
  } catch (err) {
    console.error("zvoove_document_export_unexpected_error", { message: err instanceof Error ? err.name : "UNKNOWN" });
    return finalizeFailed(claim.claimToken, "unexpected_error");
  }
}

async function finalizeFailed(
  claimToken: string,
  errorCode: ExportErrorCode,
  resolvedResourceType?: "candidate" | "employee",
  resolvedResourceId?: string,
): Promise<DocumentsOnlyExportOutcome> {
  const result = await finalizeExportAttempt({
    claimToken,
    status: "failed",
    errorCode,
    attemptedFields: [],
    resolvedResourceType,
    resolvedResourceId,
  });
  return { status: "failed", errorCode, ...(result.finalized ? {} : { finalizeFailed: true }) };
}
