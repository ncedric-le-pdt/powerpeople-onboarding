import "server-only";
import { acquireExportClaim, reconcileExportLink, finalizeExportAttempt } from "./export-claim-rpc";
import { resolvePersonalnummerIdentityCore } from "./personalnummer-identity-resolver";
import { loadApplicantIdentityNames } from "./applicant-identity-names";
import { logIdentityReadFailure } from "./identity-read-diagnostic";
import { candidateKontaktTypeFor, employeeDocumentRouteFor } from "./document-routing";
import { buildCombinedPermit, loadSource } from "./document-source";
import { sha256Hex } from "./document-bytes";
import { exceedsExportLimit } from "./export-size-limit";
import { optimizeSingleFileForExport } from "./export-optimize";
import { listCandidateFileIdentities } from "./candidate-document-adapter";
import { listEmployeeDocuments } from "./employee-document-adapter";
import { verifyRemoteDocumentPresence, type PresenceResult, type RemoteFileIdentity } from "./document-presence";
import {
  findSettledDocumentExport,
  getApplicantDocumentsForExport,
  getLohnRejectedDocumentIds,
  resolveDocumentExportByEvidence,
} from "./document-export-rpc";
import { evaluateDocumentEligibility } from "./document-eligibility";
import { logPresenceUnknown } from "./diagnostic-log";
import type { ExportErrorCode } from "./errors";

/**
 * Recovery of one document whose Zvoove export is stuck at
 * 'reconciliation_required' ("Zvoove-Übertragung unklar").
 *
 * It never uploads, deletes or edits anything in Zvoove. Two entry points,
 * with deliberately different powers:
 *
 *   reconcileUncertainDocumentExport  SEARCH. Reads Zvoove for a
 *     byte-identical copy of this exact document (SHA-256). If one is
 *     found, the database adopts it: the uncertain row is kept as history
 *     and a new 'success' row names the file, so no second upload can
 *     follow. If none is found — or anything could not be read — NOTHING
 *     changes. The system never concludes that a file is absent: the
 *     Zvoove file list is not proven to be complete, so "not in the list"
 *     is only advisory.
 *
 *   attestDocumentAbsent  ATTESTATION. An Office user states that the file
 *     is missing in Zvoove (they looked, or got it confirmed by someone
 *     with Zvoove access) and gives a reason. A byte-identical copy that
 *     IS found still wins (the document is adopted instead). Otherwise
 *     the database releases the uncertain row for a normal retry — only if
 *     the uncertain write is at least 10 minutes old — and records who
 *     attested, when, and why. The next upload is itself preceded by a
 *     presence check (document-export-service.ts).
 *
 * Both run under the same per-applicant claim as every export (scope
 * 'documents_only'), so they cannot overlap an export, and the database
 * re-verifies the claim, the Office user's branch and the current target.
 * The Zvoove reads share one fixed time budget, keeping the whole action
 * well inside the claim's 5 minute lifetime.
 * officeUserId/officeBranch must be the server-verified session values.
 */

export type DocumentReconciliationOutcome =
  | { status: "concurrent_export" }
  | { status: "claim_denied"; errorCode: ExportErrorCode }
  | { status: "not_reconcilable" }
  | { status: "adopted_existing"; documentId: string }
  | { status: "released"; documentId: string }
  | { status: "no_match_found" }
  | { status: "not_releasable" }
  | { status: "too_recent" }
  | { status: "unclear"; reason: "verification_incomplete" | "recording_failed" }
  | { status: "failed"; errorCode: ExportErrorCode };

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

type RecoveryParams = {
  applicantId: string;
  documentId: string;
  officeBranch: string;
  officeUserId: string;
  /** Why Office performs the action — stored in the audit trail. */
  note: string;
};

export function reconcileUncertainDocumentExport(params: RecoveryParams): Promise<DocumentReconciliationOutcome> {
  return runRecovery(params, "search");
}

export function attestDocumentAbsent(params: RecoveryParams): Promise<DocumentReconciliationOutcome> {
  return runRecovery(params, "attest");
}

async function runRecovery(params: RecoveryParams, mode: "search" | "attest"): Promise<DocumentReconciliationOutcome> {
  const officeNote = params.note.trim().slice(0, MAX_OFFICE_NOTE_LENGTH);
  if (officeNote === "") {
    return { status: "failed", errorCode: "unexpected_error" };
  }

  const acquired = await acquireExportClaim(params.applicantId, params.officeBranch, params.officeUserId, "documents_only");
  if (acquired.outcome === "concurrent_export") {
    return { status: "concurrent_export" };
  }
  if (acquired.outcome === "denied") {
    return { status: "claim_denied", errorCode: acquired.errorCode };
  }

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

    const notReconcilable = () =>
      finish({ status: "not_reconcilable" }, { status: "failed", errorCode: "document_reconciliation_incomplete" });

    // The document must still be a current, verified, not Lohn-rejected
    // version of an active type — the same eligibility the export applies.
    const documents = await getApplicantDocumentsForExport(claim.applicantId, claim.branch);
    const lohnRejected = await getLohnRejectedDocumentIds(claim.applicantId);
    if (documents === null || lohnRejected === null) {
      return await finish({ status: "unclear", reason: "verification_incomplete" }, { status: "failed", errorCode: "document_reconciliation_incomplete" });
    }
    const eligibility = evaluateDocumentEligibility(
      documents.map((doc) => (doc.documentId !== null && lohnRejected.has(doc.documentId) ? { ...doc, status: "rejected" as const } : doc)),
    );
    const single = eligibility.toExport.find((doc) => doc.documentId === params.documentId);
    // One of the two files of a combined PDF is reconciled through the combined PDF it is
    // part of: that is the upload whose outcome may be unclear.
    const pair = eligibility.pairs.find((p) => p.files.some((file) => file.documentId === params.documentId));
    const documentType = single?.documentType ?? pair?.documentType;
    if (!documentType) {
      return await notReconcilable();
    }

    const route =
      identity.resourceType === "candidate" ? candidateKontaktTypeFor(documentType) : employeeDocumentRouteFor(documentType);
    if (route === null) {
      return await notReconcilable();
    }

    const incompleteVerification = () =>
      finish({ status: "unclear", reason: "verification_incomplete" }, { status: "failed", errorCode: "document_reconciliation_incomplete" });

    // The upload under review: its anchor document, idempotency key and the
    // bytes whose copy in Zvoove is looked for.
    let target: { anchorId: string; checksum: string; contentChecksum: string; byteLength: number } | null = null;
    let settled: Awaited<ReturnType<typeof findSettledDocumentExport>> = null;

    const lookup = (anchorId: string, checksum: string) =>
      findSettledDocumentExport({
        applicantDocumentId: anchorId,
        sha256Checksum: checksum,
        resolvedResourceType: identity.resourceType,
        resolvedResourceId: identity.resourceId,
        documentRoute: route,
      });

    if (pair) {
      const combined = await buildCombinedPermit(claim.applicantId, pair.documentType, pair.files[0].documentId, pair.files[1].documentId);
      if (!combined) {
        return await incompleteVerification();
      }
      const combinedSettled = await lookup(pair.files[0].documentId, combined.evidenceChecksum);
      if (combinedSettled?.status === "reconciliation_required") {
        settled = combinedSettled;
        target = {
          anchorId: pair.files[0].documentId,
          checksum: combined.evidenceChecksum,
          contentChecksum: combined.contentSha256,
          byteLength: combined.bytes.length,
        };
      }
    }

    // A single file: any document that is not part of a pair, and a side of
    // a pair whose uncertain upload predates combined PDFs.
    if (!target) {
      const source = await loadSource(claim.applicantId, documentType, params.documentId);
      if (!source) {
        return await incompleteVerification();
      }
      settled = await lookup(params.documentId, source.sha256);
      // The idempotency key is the stored file's hash, but an oversized file left as its
      // optimized copy (see prepareDocument), so that copy is what to look for in Zvoove.
      let sent = { bytes: source.bytes, contentChecksum: source.sha256 };
      if (exceedsExportLimit(source.bytes.length)) {
        const optimized = await optimizeSingleFileForExport(source.bytes, source.mimeType);
        if (!optimized) {
          return await incompleteVerification();
        }
        sent = { bytes: optimized.bytes, contentChecksum: sha256Hex(optimized.bytes) };
      }
      target = { anchorId: params.documentId, checksum: source.sha256, contentChecksum: sent.contentChecksum, byteLength: sent.bytes.length };
    }

    if (!settled || settled.status !== "reconciliation_required") {
      return await notReconcilable();
    }
    const checksum = target.checksum;

    const knownFile: RemoteFileIdentity | null =
      settled.zvooveContactId !== null && settled.zvooveContactDbId !== null
        ? { contactId: settled.zvooveContactId, contactDbId: settled.zvooveContactDbId }
        : null;

    const incomplete = incompleteVerification;

    const presence = await verifyRemoteDocumentPresence({
      listFiles:
        identity.resourceType === "candidate"
          ? (onFailure) => listCandidateFileIdentities(identity.resourceId, onFailure)
          : (onFailure) => listEmployeeDocuments(identity.resourceId, onFailure),
      expectedSha256: target.contentChecksum,
      expectedBytes: target.byteLength,
      knownFile,
    });
    logPresenceUnknown({ purpose: "recovery_search", presence, correlation: { attemptId: claim.attemptId, documentType } });

    const base = {
      claimToken: claim.claimToken,
      applicantId: claim.applicantId,
      applicantDocumentId: target.anchorId,
      sha256Checksum: checksum,
      resolvedResourceType: identity.resourceType,
      resolvedResourceId: identity.resourceId,
      documentRoute: route,
      resolvedBy: params.officeUserId,
    } as const;

    const settleOutcome = async (resolved: Awaited<ReturnType<typeof resolveDocumentExportByEvidence>>) => {
      if (!resolved.resolved) {
        if (resolved.reason === "too_recent") {
          return finish({ status: "too_recent" }, { status: "failed", errorCode: "document_reconciliation_incomplete" });
        }
        if (resolved.reason === "not_awaiting") {
          return notReconcilable();
        }
        return finish({ status: "unclear", reason: "recording_failed" }, { status: "failed", errorCode: "document_reconciliation_incomplete" });
      }
      return finish(
        resolved.resolution === "adopted"
          ? { status: "adopted_existing", documentId: params.documentId }
          : { status: "released", documentId: params.documentId },
        { status: "success" },
      );
    };

    // A byte-identical copy in Zvoove always wins, in both modes.
    if (presence.outcome === "found") {
      return await settleOutcome(
        await resolveDocumentExportByEvidence({
          ...base,
          outcome: "adopted_existing",
          note: `${officeNote} [${describeEvidence(presence)}]`,
          zvooveContactId: presence.file.contactId,
          zvooveContactDbId: presence.file.contactDbId,
        }),
      );
    }

    if (mode === "search") {
      // Nothing was proven either way, so nothing changes. "No match" is
      // advisory (the Zvoove list is not proven complete), never absence.
      if (presence.outcome === "no_match") {
        return await finish({ status: "no_match_found" }, { status: "success" });
      }
      return await incomplete();
    }

    // mode === "attest": Office states the file is missing in Zvoove.
    if (knownFile) {
      // The uncertain row names a Zvoove file whose content did not match.
      // That file exists, so it can never be released as "missing".
      return await finish({ status: "not_releasable" }, { status: "failed", errorCode: "document_reconciliation_incomplete" });
    }
    return await settleOutcome(
      await resolveDocumentExportByEvidence({
        ...base,
        outcome: "attested_absent",
        note: `Office bestätigt: Datei in zvoove nicht vorhanden. Begründung: ${officeNote} [${describeEvidence(presence)}]`,
      }),
    );
  } catch (err) {
    console.error("zvoove_document_reconciliation_unexpected_error", { message: err instanceof Error ? err.name : "UNKNOWN" });
    return finish({ status: "failed", errorCode: "unexpected_error" }, { status: "failed", errorCode: "unexpected_error" });
  }
}
