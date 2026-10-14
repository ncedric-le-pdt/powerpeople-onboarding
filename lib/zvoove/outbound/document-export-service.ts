import "server-only";
import { evaluateDocumentEligibility } from "./document-eligibility";
import { controlledExportFilename } from "@/lib/onboarding/document-sides";
import { candidateKontaktTypeFor, employeeDocumentRouteFor, type CandidateKontaktType } from "./document-routing";
import { downloadDocumentBytes, loadStoredDocument, sha256Hex } from "./document-bytes";
import { exportDocumentToCandidate, listCandidateFileIdentities } from "./candidate-document-adapter";
import { exportDocumentToEmployee, listEmployeeDocuments } from "./employee-document-adapter";
import { RECOVERY_TIME_BUDGET_MS, verifyRemoteDocumentPresence } from "./document-presence";
import { runReceiptExportStep } from "./receipt-export";
import { CLAIM_BUDGET_MS, MIN_PRESENCE_CHECK_MS, documentWorkAllowanceMs } from "./document-export-budget";
import {
  findSettledDocumentExport,
  getApplicantDocumentsForExport,
  getLohnRejectedDocumentIds,
  hasPriorUploadAttempt,
  recordDocumentExportResult,
} from "./document-export-rpc";
import type { DocumentExportIssue, DocumentExportState, DocumentExportStateEntry } from "./errors";

/**
 * The document-export phase — shared by the full applicant export (run
 * after the structured phase resolves as success or already_current, and
 * before finalize) and by the documents-only export (which runs nothing
 * else). Never runs at all if the structured phase itself failed.
 *
 * Each current document is judged on its own (see document-eligibility.ts):
 * only a verified document is ever a candidate, and a document that is
 * missing, unreviewed or rejected is simply skipped — never an issue and
 * never a block. A candidate is then skipped when its exact version/
 * target/route is already settled; a settled 'reconciliation_required'
 * stays blocked from automatic retry and is reported as an issue.
 * Eligibility is always computed from a fresh read, never carried over
 * from claim-acquire time.
 *
 * `states` lists every document this phase looked at (exported, failed or
 * reconciliation_required), so callers can show each row's outcome
 * without re-reading.
 */
export type DocumentPhaseResult =
  | { outcome: "clear"; states: DocumentExportStateEntry[]; newlyExportedCount: number }
  | { outcome: "issues"; issues: DocumentExportIssue[]; states: DocumentExportStateEntry[]; newlyExportedCount: number }
  | { outcome: "phase_error" };

type PreparedDocument = {
  documentType: string;
  documentId: string;
  route: string;
  checksum: string;
  bytes: Buffer;
  filename: string;
  mimeType: string;
  /** Size the database recorded at upload — the bytes read back from Storage must match it. */
  expectedSize: number;
};

// ---------------------------------------------------------------------
// Time budget. The export claim goes stale after 5 minutes; a phase that
// outlives it can lose its claim (a later export may abandon this attempt,
// and results recorded afterwards are refused). So no document is started
// unless the work it may need still fits inside the claim, with a margin:
// uploads and read-backs of a large file take up to 60 s each, the
// candidate path adds lookups, listing and a bounded reconciliation, and a
// retried document may first need a (bounded) presence check. Documents
// that do not fit are NOT attempted — they are reported as not transferred
// and stay retryable; nothing is recorded for them. (Constants: document-export-budget.ts.)
// ---------------------------------------------------------------------

/**
 * Resolves one eligible document to its route + bytes + checksum, or
 * `null` (with an issue already pushed) when its route is unmapped
 * (nothing to export, not an issue) or its Storage read failed (an
 * issue). Shared by both the candidate and employee export loops below
 * so the "load + checksum" step is identical regardless of resolved
 * resource type.
 */
async function prepareDocument(
  applicantId: string,
  resolvedResourceType: "candidate" | "employee",
  doc: { documentType: string; documentId: string },
  issues: DocumentExportIssue[],
  states: DocumentExportStateEntry[],
): Promise<PreparedDocument | null> {
  const route = resolvedResourceType === "candidate" ? candidateKontaktTypeFor(doc.documentType) : employeeDocumentRouteFor(doc.documentType);
  if (route === null) {
    return null;
  }

  const stored = await loadStoredDocument(applicantId, doc.documentId);
  if (!stored) {
    issues.push({ documentType: doc.documentType, outcome: "failed" });
    states.push({ documentId: doc.documentId, state: "failed" });
    return null;
  }

  const bytes = await downloadDocumentBytes(stored.storagePath);
  if (!bytes) {
    issues.push({ documentType: doc.documentType, outcome: "failed" });
    states.push({ documentId: doc.documentId, state: "failed" });
    return null;
  }

  // Integrity check before anything leaves for Zvoove: an empty or
  // size-mismatching read from Storage (truncated download, wrong object)
  // must never be sent, and its checksum must never become export
  // evidence. Nothing is uploaded; the row stays retryable.
  if (bytes.length === 0 || (typeof stored.fileSize === "number" && bytes.length !== stored.fileSize)) {
    console.error("zvoove_document_export_precheck_failed", { documentType: doc.documentType, reason: "size_mismatch" });
    issues.push({ documentType: doc.documentType, outcome: "failed" });
    states.push({ documentId: doc.documentId, state: "failed" });
    return null;
  }

  return {
    documentType: doc.documentType,
    documentId: doc.documentId,
    route,
    checksum: sha256Hex(bytes),
    bytes,
    // Permit documents (Aufenthaltstitel, Arbeitserlaubnis) go to Zvoove
    // under a controlled, descriptive name that includes the side; every
    // other document keeps its original file name, as before.
    filename:
      controlledExportFilename({
        documentType: doc.documentType,
        side: stored.side ?? null,
        mimeType: stored.mimeType,
        documentId: doc.documentId,
      }) ?? stored.originalFilename,
    mimeType: stored.mimeType,
    expectedSize: bytes.length,
  };
}

/**
 * Never throws — an uncaught exception here would otherwise propagate up
 * through the caller into the top-level catch, which finalizes as a
 * blanket 'failed'. That would be actively misleading: by the time this
 * phase runs, the structured phase has already confirmed success/
 * already_current against the real Zvoove API, and a document upload may
 * have genuinely landed before the exception occurred. Every internal
 * error is instead converted to `phase_error`, which finalizes as
 * 'partial_success' — a visible "documents need attention" condition that
 * never hides a real write behind a status that looks like nothing
 * happened.
 */
export async function runDocumentExportPhase(params: {
  claimToken: string;
  applicantId: string;
  officeBranch: string;
  resolvedResourceType: "candidate" | "employee";
  resolvedResourceId: string;
  /** See AcquiredExportClaim.acquiredAtMs; defaults to "now" when the caller does not know. */
  claimAcquiredAtMs?: number;
}): Promise<DocumentPhaseResult> {
  try {
    return await runDocumentExportPhaseUnsafe(params);
  } catch (err) {
    console.error("zvoove_document_export_phase_unexpected_error", { message: err instanceof Error ? err.name : "UNKNOWN" });
    return { outcome: "phase_error" };
  }
}

async function runDocumentExportPhaseUnsafe(params: {
  claimToken: string;
  applicantId: string;
  officeBranch: string;
  resolvedResourceType: "candidate" | "employee";
  resolvedResourceId: string;
  claimAcquiredAtMs?: number;
}): Promise<DocumentPhaseResult> {
  const documents = await getApplicantDocumentsForExport(params.applicantId, params.officeBranch);
  if (documents === null) {
    return { outcome: "phase_error" };
  }

  // A version Lohn rejected stays 'verified' in the database (history), so
  // it is judged as rejected here: never exported again, not even to a
  // different Zvoove target. A failed lookup exports nothing.
  const lohnRejected = await getLohnRejectedDocumentIds(params.applicantId);
  if (lohnRejected === null) {
    return { outcome: "phase_error" };
  }

  const eligibility = evaluateDocumentEligibility(
    documents.map((doc) =>
      doc.documentId !== null && lohnRejected.has(doc.documentId) ? { ...doc, status: "rejected" as const } : doc,
    ),
  );

  const phaseStartedAt = Date.now();
  const issues: DocumentExportIssue[] = [];
  const states: DocumentExportStateEntry[] = [];
  // Documents actually sent to Zvoove by THIS run (not skipped as already
  // settled) — lets a documents-only caller tell "transferred something"
  // from "nothing new to transfer".
  let newlyExportedCount = 0;

  for (const doc of eligibility.toExport) {
    const prepared = await prepareDocument(params.applicantId, params.resolvedResourceType, doc, issues, states);
    if (!prepared) {
      continue;
    }

    const alreadySettled = await findSettledDocumentExport({
      applicantDocumentId: prepared.documentId,
      sha256Checksum: prepared.checksum,
      resolvedResourceType: params.resolvedResourceType,
      resolvedResourceId: params.resolvedResourceId,
      documentRoute: prepared.route,
    });

    if (alreadySettled) {
      if (alreadySettled.status === "reconciliation_required") {
        // Blocked from automatic retry: an ambiguous write may already
        // have landed in Zvoove, and retrying could duplicate the file.
        issues.push({ documentType: prepared.documentType, outcome: "reconciliation_required" });
        states.push({ documentId: prepared.documentId, state: "reconciliation_required" });
      } else {
        // A prior 'success' for this exact (document version, resolved
        // target, route) combination — idempotent skip, never re-uploaded.
        states.push({ documentId: prepared.documentId, state: "exported" });
      }
      continue;
    }

    // Duplicate guard for a RETRY. If an earlier attempt for this exact
    // document may have left a file in Zvoove (it was uncertain, failed at
    // the upload/read-back stage, or was released by an Office
    // attestation), nothing is uploaded before Zvoove has been read:
    //   a byte-identical copy exists  -> it is recorded as exported
    //                                    (adopted), nothing is sent;
    //   Zvoove could not be read       -> nothing is sent this run;
    //   the readable files do not match -> the upload proceeds (this is
    //     advisory only: the decision to retry was already made by the
    //     clean-failure rules or by an Office attestation).
    const retryKey = {
      applicantDocumentId: prepared.documentId,
      sha256Checksum: prepared.checksum,
      resolvedResourceType: params.resolvedResourceType,
      resolvedResourceId: params.resolvedResourceId,
      documentRoute: prepared.route,
    };
    const claimDeadline = (params.claimAcquiredAtMs ?? phaseStartedAt) + CLAIM_BUDGET_MS;
    const workAllowance = documentWorkAllowanceMs(prepared.bytes.length);
    const needsGuard = await hasPriorUploadAttempt(retryKey);
    const timeLeft = claimDeadline - Date.now();
    if (timeLeft < workAllowance + (needsGuard ? MIN_PRESENCE_CHECK_MS : 0)) {
      // Not enough claim lifetime left to finish this document safely.
      console.error("zvoove_document_export_deferred", { documentType: prepared.documentType, reason: "claim_time_budget" });
      issues.push({ documentType: prepared.documentType, outcome: "failed" });
      states.push({ documentId: prepared.documentId, state: "failed" });
      continue;
    }

    if (needsGuard) {
      let presence: Awaited<ReturnType<typeof verifyRemoteDocumentPresence>>;
      try {
        presence = await verifyRemoteDocumentPresence({
        listFiles:
          params.resolvedResourceType === "candidate"
            ? () => listCandidateFileIdentities(params.resolvedResourceId)
            : () => listEmployeeDocuments(params.resolvedResourceId),
        expectedSha256: prepared.checksum,
        expectedBytes: prepared.bytes.length,
        // Never more than recovery's own budget, and never so much that
        // the upload that may follow would no longer fit in the claim.
        timeBudgetMs: Math.min(RECOVERY_TIME_BUDGET_MS, timeLeft - workAllowance),
        });
      } catch {
        // A failed check is never a reason to upload.
        presence = { outcome: "unknown", reason: "listing_failed" };
      }

      if (presence.outcome === "found") {
        const recorded = await recordDocumentExportResult({
          claimToken: params.claimToken,
          applicantId: params.applicantId,
          applicantDocumentId: prepared.documentId,
          sha256Checksum: prepared.checksum,
          resolvedResourceType: params.resolvedResourceType,
          resolvedResourceId: params.resolvedResourceId,
          documentRoute: prepared.route,
          status: "success",
          zvooveContactId: presence.file.contactId,
          zvooveContactDbId: presence.file.contactDbId,
          fileSizeBytes: prepared.expectedSize,
        });
        const adoptedState: DocumentExportState = recorded.recorded ? "exported" : "reconciliation_required";
        states.push({ documentId: prepared.documentId, state: adoptedState });
        if (adoptedState !== "exported") {
          issues.push({ documentType: prepared.documentType, outcome: "reconciliation_required" });
        }
        continue;
      }

      if (presence.outcome === "unknown") {
        issues.push({ documentType: prepared.documentType, outcome: "failed" });
        states.push({ documentId: prepared.documentId, state: "failed" });
        continue;
      }
    }

    const state =
      params.resolvedResourceType === "candidate"
        ? await exportAsCandidate(params, prepared)
        : await exportAsEmployee(params, prepared);

    states.push({ documentId: prepared.documentId, state });
    if (state === "exported") {
      newlyExportedCount += 1;
    }
    if (state !== "exported") {
      issues.push({ documentType: prepared.documentType, outcome: state });
    }
  }

  // The system-generated Einreichungsnachweis follows the applicant's documents (inert while the
  // PE gate is closed; see receipt-export-gate.ts). It never affects the documents above.
  const receiptStep = await runReceiptExportStep({
    claimToken: params.claimToken,
    applicantId: params.applicantId,
    officeBranch: params.officeBranch,
    resolvedResourceType: params.resolvedResourceType,
    resolvedResourceId: params.resolvedResourceId,
    claimDeadlineMs: (params.claimAcquiredAtMs ?? phaseStartedAt) + CLAIM_BUDGET_MS,
  });
  newlyExportedCount += receiptStep.newlyExportedCount;
  if (receiptStep.issue) {
    issues.push(receiptStep.issue);
  }

  return issues.length > 0 ? { outcome: "issues", issues, states, newlyExportedCount } : { outcome: "clear", states, newlyExportedCount };
}

async function exportAsCandidate(
  params: { claimToken: string; applicantId: string; resolvedResourceType: "candidate" | "employee"; resolvedResourceId: string },
  prepared: PreparedDocument,
): Promise<DocumentExportState> {
  const adapterResult = await exportDocumentToCandidate({
    candidateResourceId: params.resolvedResourceId,
    kontaktType: prepared.route as CandidateKontaktType,
    fileBuffer: prepared.bytes,
    filename: prepared.filename,
    mimeType: prepared.mimeType,
    expectedSha256: prepared.checksum,
  });

  const recorded = await recordDocumentExportResult({
    claimToken: params.claimToken,
    applicantId: params.applicantId,
    applicantDocumentId: prepared.documentId,
    sha256Checksum: prepared.checksum,
    resolvedResourceType: "candidate",
    resolvedResourceId: params.resolvedResourceId,
    documentRoute: prepared.route,
    status: adapterResult.outcome,
    ...(adapterResult.outcome === "success"
      ? {
          zvooveKontaktId: adapterResult.zvooveKontaktId,
          zvooveContactId: adapterResult.zvooveContactId,
          zvooveContactDbId: adapterResult.zvooveContactDbId,
        }
      : {
          errorCode: adapterResult.errorCode,
          errorHttpStatus: adapterResult.errorHttpStatus,
          failureStage: adapterResult.failureStage,
          // A file identity the upload answered with is kept, so a later
          // recovery verifies exactly that file.
          ...(adapterResult.outcome === "reconciliation_required"
            ? {
                zvooveKontaktId: adapterResult.zvooveKontaktId,
                zvooveContactId: adapterResult.zvooveContactId,
                zvooveContactDbId: adapterResult.zvooveContactDbId,
              }
            : {}),
        }),
    fileSizeBytes: prepared.expectedSize,
  });

  if (!recorded.recorded) {
    // The adapter's outcome is known but could not be durably audited —
    // never silently treated as success regardless of what the adapter
    // itself reported.
    return "reconciliation_required";
  }

  return adapterResult.outcome === "success" ? "exported" : adapterResult.outcome;
}

async function exportAsEmployee(
  params: { claimToken: string; applicantId: string; resolvedResourceType: "candidate" | "employee"; resolvedResourceId: string },
  prepared: PreparedDocument,
): Promise<DocumentExportState> {
  const adapterResult = await exportDocumentToEmployee({
    employeeResourceId: params.resolvedResourceId,
    fileBuffer: prepared.bytes,
    filename: prepared.filename,
    mimeType: prepared.mimeType,
    expectedSha256: prepared.checksum,
  });

  const recorded = await recordDocumentExportResult({
    claimToken: params.claimToken,
    applicantId: params.applicantId,
    applicantDocumentId: prepared.documentId,
    sha256Checksum: prepared.checksum,
    resolvedResourceType: "employee",
    resolvedResourceId: params.resolvedResourceId,
    documentRoute: prepared.route,
    status: adapterResult.outcome,
    ...(adapterResult.outcome === "success"
      ? { zvooveContactId: adapterResult.zvooveContactId, zvooveContactDbId: adapterResult.zvooveContactDbId }
      : {
          errorCode: adapterResult.errorCode,
          errorHttpStatus: adapterResult.errorHttpStatus,
          failureStage: adapterResult.failureStage,
          ...(adapterResult.outcome === "reconciliation_required"
            ? { zvooveContactId: adapterResult.zvooveContactId, zvooveContactDbId: adapterResult.zvooveContactDbId }
            : {}),
        }),
    fileSizeBytes: prepared.expectedSize,
  });

  if (!recorded.recorded) {
    return "reconciliation_required";
  }

  return adapterResult.outcome === "success" ? "exported" : adapterResult.outcome;
}
