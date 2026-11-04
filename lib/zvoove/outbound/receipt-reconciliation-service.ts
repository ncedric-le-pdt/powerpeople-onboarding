import "server-only";
import { acquireExportClaim, reconcileExportLink, finalizeExportAttempt } from "./export-claim-rpc";
import { resolvePersonalnummerIdentityCore } from "./personalnummer-identity-resolver";
import { loadApplicantIdentityNames } from "./applicant-identity-names";
import { logIdentityReadFailure } from "./identity-read-diagnostic";
import { listCandidateFileIdentities } from "./candidate-document-adapter";
import { listEmployeeDocuments } from "./employee-document-adapter";
import { logPresenceUnknown } from "./diagnostic-log";
import { verifyRemoteDocumentPresence, type PresenceResult, type RemoteFileIdentity } from "./document-presence";
import {
  findSettledReceiptExport,
  getFinalizedReceiptForExport,
  resolveReceiptExportByEvidence,
  type ReceiptExportKey,
} from "./receipt-export-rpc";
import { RECEIPT_DOCUMENT_ROUTE } from "./receipt-export-gate";
import { loadVerifiedReceiptBytes } from "@/lib/receipt/receipt-service";
import type { DocumentReconciliationOutcome } from "./document-reconciliation-service";
import type { ExportErrorCode } from "./errors";

/**
 * Recovery of an Einreichungsnachweis whose Zvoove transfer is stuck at 'reconciliation_required'
 * - the receipt twin of document-reconciliation-service.ts, with the same two entry points and the
 * same limits: it never uploads, deletes or edits anything in Zvoove;
 *
 *   reconcileUncertainReceiptExport  SEARCH: reads Zvoove for a byte-identical copy (SHA-256); if
 *     found the database adopts it, otherwise NOTHING changes (the Zvoove file list is not proven
 *     complete, so "not found" is never evidence of absence).
 *   attestReceiptAbsent  ATTESTATION: an Office user states the file is missing and gives a reason;
 *     a found identical copy still wins; otherwise the uncertain row is released for a normal retry
 *     (at least 10 minutes old, no remote file named) and who/when/why is recorded.
 *
 * The result reuses DocumentReconciliationOutcome (its `documentId` carries the receipt id), so the
 * Office mapping of outcomes is the same as for documents. Runs under the same per-applicant claim
 * as every export (scope 'documents_only'); the database re-verifies claim, branch and target.
 */

const MAX_OFFICE_NOTE_LENGTH = 800;

function describeEvidence(presence: PresenceResult): string {
  switch (presence.outcome) {
    case "found":
      return `Abgleich mit zvoove: identische Datei gefunden (${presence.matchingFiles}).`;
    case "no_match":
      return `Abgleich mit zvoove: keine identische Datei in der Dateiliste gefunden (${presence.filesChecked} Dateien geprüft; die Liste gilt nicht als vollständig).`;
    case "unknown":
      return `Abgleich mit zvoove: nicht eindeutig (${presence.reason}).`;
  }
}

type RecoveryParams = { applicantId: string; officeBranch: string; officeUserId: string; note: string };

export function reconcileUncertainReceiptExport(params: RecoveryParams): Promise<DocumentReconciliationOutcome> {
  return runRecovery(params, "search");
}

export function attestReceiptAbsent(params: RecoveryParams): Promise<DocumentReconciliationOutcome> {
  return runRecovery(params, "attest");
}

async function runRecovery(params: RecoveryParams, mode: "search" | "attest"): Promise<DocumentReconciliationOutcome> {
  const officeNote = params.note.trim().slice(0, MAX_OFFICE_NOTE_LENGTH);
  if (officeNote === "") {
    return { status: "failed", errorCode: "unexpected_error" };
  }

  const acquired = await acquireExportClaim(params.applicantId, params.officeBranch, params.officeUserId, "documents_only");
  if (acquired.outcome === "concurrent_export") return { status: "concurrent_export" };
  if (acquired.outcome === "denied") return { status: "claim_denied", errorCode: acquired.errorCode };

  const claim = acquired.claim;
  let resourceType: "candidate" | "employee" | undefined;
  let resourceId: string | undefined;

  const finish = async (
    outcome: DocumentReconciliationOutcome,
    finalize: { status: "success" } | { status: "failed"; errorCode: ExportErrorCode },
  ): Promise<DocumentReconciliationOutcome> => {
    await finalizeExportAttempt({
      claimToken: claim.claimToken,
      status: finalize.status,
      errorCode: finalize.status === "failed" ? finalize.errorCode : undefined,
      attemptedFields: [],
      resolvedResourceType: resourceType,
      resolvedResourceId: resourceId,
    });
    return outcome;
  };
  const incomplete = () =>
    finish({ status: "unclear", reason: "verification_incomplete" }, { status: "failed", errorCode: "document_reconciliation_incomplete" });
  const notReconcilable = () =>
    finish({ status: "not_reconcilable" }, { status: "failed", errorCode: "document_reconciliation_incomplete" });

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
      return await finish({ status: "failed", errorCode: identity.errorCode }, { status: "failed", errorCode: identity.errorCode });
    }
    resourceType = identity.resourceType;
    resourceId = identity.resourceId;

    if (identity.changed) {
      const reconcile = await reconcileExportLink(claim.applicantId, claim.claimToken, identity.resourceType, identity.resourceId);
      if (!reconcile.reconciled) {
        const errorCode: ExportErrorCode = "zvoove_link_reconciliation_failed";
        return await finish({ status: "failed", errorCode }, { status: "failed", errorCode });
      }
    }

    const receipt = await getFinalizedReceiptForExport(claim.applicantId, claim.branch);
    if (receipt === "error") return await incomplete();
    if (receipt === null || receipt === "not_ready") return await notReconcilable();

    const verified = await loadVerifiedReceiptBytes(receipt.ref);
    if (!verified.ok) return await incomplete();
    const bytes = verified.bytes;

    const key: ReceiptExportKey = {
      submissionReceiptId: receipt.ref.receiptId,
      sha256Checksum: receipt.ref.pdfSha256,
      resolvedResourceType: identity.resourceType,
      resolvedResourceId: identity.resourceId,
      documentRoute: RECEIPT_DOCUMENT_ROUTE,
    };
    const settled = await findSettledReceiptExport(key);
    if (settled === "error") return await incomplete();
    if (!settled || settled.status !== "reconciliation_required") return await notReconcilable();

    const knownFile: RemoteFileIdentity | null =
      settled.zvooveContactId !== null && settled.zvooveContactDbId !== null
        ? { contactId: settled.zvooveContactId, contactDbId: settled.zvooveContactDbId }
        : null;

    const presence = await verifyRemoteDocumentPresence({
      listFiles:
        identity.resourceType === "candidate"
          ? (onFailure) => listCandidateFileIdentities(identity.resourceId, onFailure)
          : (onFailure) => listEmployeeDocuments(identity.resourceId, onFailure),
      expectedSha256: key.sha256Checksum,
      expectedBytes: bytes.length,
      knownFile,
    });
    logPresenceUnknown({ purpose: "receipt_recovery", presence, correlation: { attemptId: claim.attemptId, documentType: "submission_receipt" } });

    const base = { ...key, claimToken: claim.claimToken, applicantId: claim.applicantId, resolvedBy: params.officeUserId } as const;
    const receiptId = receipt.ref.receiptId;

    const settleOutcome = async (resolved: Awaited<ReturnType<typeof resolveReceiptExportByEvidence>>) => {
      if (!resolved.resolved) {
        if (resolved.reason === "too_recent") {
          return finish({ status: "too_recent" }, { status: "failed", errorCode: "document_reconciliation_incomplete" });
        }
        if (resolved.reason === "not_awaiting") return notReconcilable();
        return finish({ status: "unclear", reason: "recording_failed" }, { status: "failed", errorCode: "document_reconciliation_incomplete" });
      }
      return finish(
        resolved.resolution === "adopted"
          ? { status: "adopted_existing", documentId: receiptId }
          : { status: "released", documentId: receiptId },
        { status: "success" },
      );
    };

    // A byte-identical copy in Zvoove always wins, in both modes.
    if (presence.outcome === "found") {
      return await settleOutcome(
        await resolveReceiptExportByEvidence({
          ...base,
          outcome: "adopted_existing",
          note: `${officeNote} [${describeEvidence(presence)}]`,
          zvooveContactId: presence.file.contactId,
          zvooveContactDbId: presence.file.contactDbId,
        }),
      );
    }

    if (mode === "search") {
      if (presence.outcome === "no_match") return await finish({ status: "no_match_found" }, { status: "success" });
      return await incomplete();
    }

    if (knownFile) {
      // The uncertain row names a Zvoove file whose content did not match: it exists, so it can
      // never be released as "missing".
      return await finish({ status: "not_releasable" }, { status: "failed", errorCode: "document_reconciliation_incomplete" });
    }
    return await settleOutcome(
      await resolveReceiptExportByEvidence({
        ...base,
        outcome: "attested_absent",
        note: `Office bestätigt: Datei in zvoove nicht vorhanden. Begründung: ${officeNote} [${describeEvidence(presence)}]`,
      }),
    );
  } catch (err) {
    console.error("zvoove_receipt_reconciliation_unexpected_error", { message: err instanceof Error ? err.name : "UNKNOWN" });
    return finish({ status: "failed", errorCode: "unexpected_error" }, { status: "failed", errorCode: "unexpected_error" });
  }
}
