import "server-only";
import { exceedsExportLimit } from "./export-size-limit";
import { reasonForAdapterOutcome } from "./issue-reasons";
import type { ZvooveErrorCode } from "../errors";
import { optimizeSingleFileForExport } from "./export-optimize";
import { sha256Hex } from "./document-bytes";
import { evaluateDocumentEligibility, type ExportablePair } from "./document-eligibility";
import { combinedExportFilename, controlledExportFilename, type DocumentSide } from "@/lib/onboarding/document-sides";
import { buildCombinedPermit, loadSource } from "./document-source";
import { safeDocumentFilename } from "@/lib/uploads/safe-filename";
import { candidateKontaktTypeFor, employeeDocumentRouteFor, type CandidateKontaktType } from "./document-routing";
import { exportDocumentToCandidate, listCandidateFileIdentities } from "./candidate-document-adapter";
import { exportDocumentToEmployee, listEmployeeDocuments } from "./employee-document-adapter";
import { RECOVERY_TIME_BUDGET_MS, verifyRemoteDocumentPresence } from "./document-presence";
import { runReceiptExportStep } from "./receipt-export";
import { correlationFields, persistedListFailure, type DocumentLogCorrelation, type ListIssue } from "../failure-fields";
import { logPresenceUnknown } from "./diagnostic-log";
import { CLAIM_BUDGET_MS, MIN_PRESENCE_CHECK_MS, documentWorkAllowanceMs } from "./document-export-budget";
import {
  findSettledDocumentExport,
  getApplicantDocumentsForExport,
  getLohnRejectedDocumentIds,
  hasExportEvidenceOnAnotherTarget,
  hasPriorUploadAttempt,
  recordDocumentExportResult,
} from "./document-export-rpc";
import type {
  DocumentExportIssue,
  DocumentExportState,
  DocumentExportStateEntry,
  DocumentFailureStage,
  DocumentIssueReason,
} from "./errors";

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
 * Aufenthaltstitel and Arbeitserlaubnis take up to two files. One verified
 * file is sent alone. When two are verified they are merged (in the order
 * of orderPermitFiles) into ONE PDF and sent with ONE upload; the export
 * row is anchored on the first file, its idempotency key is derived from
 * both source hashes, and both source documents are recorded with it (see
 * combined-permit-pdf.ts, document-source.ts and the
 * applicant_zvoove_document_export_sources table). A second file that is
 * not verified never holds the first back. Everything else — the settled-export skip, no automatic retry
 * after an uncertain outcome, the presence check before a retry, the claim
 * time budget — applies to the pair exactly as to a single document.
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
  /** The document the export row is anchored on (the Vorseite for a combined PDF). */
  documentId: string;
  route: string;
  /** Idempotency key: the file's SHA-256, or — for a combined PDF — a key derived from both source hashes. */
  checksum: string;
  /** SHA-256 of `bytes` as they are sent; used to verify the upload and to look for an existing remote copy. */
  contentChecksum: string;
  bytes: Buffer;
  filename: string;
  mimeType: string;
  /** Size of `bytes` as sent (for a single file: what the database recorded at upload). */
  expectedSize: number;
  /** Combined PDF only: the two source documents behind this one upload (see CombinedExportSource for the side vocabulary). */
  sources?: { documentId: string; side: DocumentSide; sha256: string }[];
  /** Every document this upload settles (the anchor, plus the second file of a pair). */
  documentIds: string[];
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

function routeFor(resolvedResourceType: "candidate" | "employee", documentType: string): string | null {
  return resolvedResourceType === "candidate" ? candidateKontaktTypeFor(documentType) : employeeDocumentRouteFor(documentType);
}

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
  const route = routeFor(resolvedResourceType, doc.documentType);
  if (route === null) {
    return null;
  }

  const source = await loadSource(applicantId, doc.documentType, doc.documentId);
  if (!source) {
    issues.push({ documentType: doc.documentType, outcome: "failed", reason: "source_unreadable", failureStage: "precheck" });
    states.push({ documentId: doc.documentId, state: "failed" });
    return null;
  }

  // The copy that is sent must fit the zvoove limit. A file that fits goes out
  // exactly as stored; a larger one is replaced by a smaller copy (the stored
  // original is never changed), and when none fits nothing is uploaded.
  let sentBytes = source.bytes;
  let sentMimeType = source.mimeType;
  let sentContentChecksum = source.sha256;
  if (exceedsExportLimit(sentBytes.length)) {
    const optimized = await optimizeSingleFileForExport(sentBytes, sentMimeType);
    if (!optimized) {
      console.error("zvoove_document_export_precheck_failed", { documentType: doc.documentType, reason: "too_large" });
      issues.push({ documentType: doc.documentType, outcome: "failed", reason: "too_large", failureStage: "precheck" });
      states.push({ documentId: doc.documentId, state: "failed" });
      return null;
    }
    sentBytes = optimized.bytes;
    sentMimeType = optimized.mimeType;
    sentContentChecksum = sha256Hex(optimized.bytes);
  }

  return {
    documentType: doc.documentType,
    documentId: doc.documentId,
    route,
    checksum: source.sha256,
    contentChecksum: sentContentChecksum,
    bytes: sentBytes,
    // Permit documents without a side (uploaded before sides existed) go
    // to Zvoove under a controlled, descriptive name; every other
    // document keeps its original file name, as before.
    filename:
      controlledExportFilename({
        documentType: doc.documentType,
        side: source.side,
        mimeType: sentMimeType,
        documentId: doc.documentId,
      }) ??
      safeDocumentFilename(
        sentMimeType === source.mimeType ? source.originalFilename : source.originalFilename.replace(/\.[A-Za-z0-9]{1,5}$/, "") + ".jpg",
        sentMimeType,
      ),
    mimeType: sentMimeType,
    expectedSize: sentBytes.length,
    documentIds: [doc.documentId],
  };
}

/**
 * Two verified permit files -> one PDF "Aufenthaltstitel.pdf" /
 * "Arbeitserlaubnis.pdf". Both originals are read (never modified) and
 * merged in memory in the pair's deterministic order. Returns null — with
 * ONE issue and a failed state for both documents — when a file cannot be
 * read or merged; nothing is uploaded and nothing is recorded, so the pair
 * stays retryable.
 */
async function preparePair(
  applicantId: string,
  resolvedResourceType: "candidate" | "employee",
  pair: ExportablePair,
  issues: DocumentExportIssue[],
  states: DocumentExportStateEntry[],
): Promise<PreparedDocument | null> {
  const route = routeFor(resolvedResourceType, pair.documentType);
  if (route === null) {
    return null;
  }

  const combined = await buildCombinedPermit(applicantId, pair.documentType, pair.files[0].documentId, pair.files[1].documentId);
  if (!combined) {
    issues.push({ documentType: pair.documentType, outcome: "failed", reason: "conversion_failed", failureStage: "precheck" });
    states.push({ documentId: pair.files[0].documentId, state: "failed" }, { documentId: pair.files[1].documentId, state: "failed" });
    return null;
  }

  if (exceedsExportLimit(combined.bytes.length)) {
    console.error("zvoove_document_export_precheck_failed", { documentType: pair.documentType, reason: "too_large" });
    issues.push({ documentType: pair.documentType, outcome: "failed", reason: "too_large", failureStage: "precheck" });
    states.push({ documentId: pair.files[0].documentId, state: "failed" }, { documentId: pair.files[1].documentId, state: "failed" });
    return null;
  }

  return {
    documentType: pair.documentType,
    documentId: pair.files[0].documentId,
    route,
    checksum: combined.evidenceChecksum,
    contentChecksum: combined.contentSha256,
    bytes: combined.bytes,
    filename: combinedExportFilename(pair.documentType) ?? `${pair.documentType}.pdf`,
    mimeType: "application/pdf",
    expectedSize: combined.bytes.length,
    sources: combined.sources,
    documentIds: [pair.files[0].documentId, pair.files[1].documentId],
  };
}

/** One state entry per document the upload settles (both sides of a combined PDF). */
function pushStates(states: DocumentExportStateEntry[], prepared: PreparedDocument, state: DocumentExportState): void {
  for (const documentId of prepared.documentIds) {
    states.push({ documentId, state });
  }
}

/** The two source documents of a combined PDF, as recorded with its export row. */
function sourceEvidence(prepared: PreparedDocument): { sourceDocuments?: NonNullable<PreparedDocument["sources"]>; combinedContentSha256?: string } {
  return prepared.sources ? { sourceDocuments: prepared.sources, combinedContentSha256: prepared.contentChecksum } : {};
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
  /** Export attempt id, for log correlation only. */
  attemptId?: string | null;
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
  attemptId?: string | null;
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
  // Whether earlier exports of this applicant went to another zvoove target (a converted applicant). Read at most
  // once per run, and only when a document is about to be uploaded. Fails closed (true) when it cannot be read.
  let anotherTargetEvidence: boolean | null = null;
  const hasOtherTargetEvidence = async (): Promise<boolean> => {
    anotherTargetEvidence ??= await hasExportEvidenceOnAnotherTarget({
      applicantId: params.applicantId,
      resolvedResourceType: params.resolvedResourceType,
      resolvedResourceId: params.resolvedResourceId,
    });
    return anotherTargetEvidence;
  };
  const issues: DocumentExportIssue[] = [];
  const states: DocumentExportStateEntry[] = [];
  // Documents actually sent to Zvoove by THIS run (not skipped as already
  // settled) — lets a documents-only caller tell "transferred something"
  // from "nothing new to transfer".
  let newlyExportedCount = 0;

  // A permit with two verified files leaves as ONE combined PDF; everything
  // else, including a permit with a single verified file, is exported on its
  // own. An unverified or missing second file never holds anything back.
  type Unit = { kind: "single"; doc: { documentType: string; documentId: string } } | { kind: "pair"; pair: ExportablePair };
  const units: Unit[] = [
    ...eligibility.toExport.map((doc): Unit => ({ kind: "single", doc })),
    ...eligibility.pairs.map((pair): Unit => ({ kind: "pair", pair })),
  ];

  for (const [unitIndex, unit] of units.entries()) {
    let prepared: PreparedDocument | null;
    if (unit.kind === "single") {
      prepared = await prepareDocument(params.applicantId, params.resolvedResourceType, unit.doc, issues, states);
    } else {
      prepared = await preparePair(params.applicantId, params.resolvedResourceType, unit.pair, issues, states);
    }
    if (!prepared) {
      continue;
    }
    const correlation: DocumentLogCorrelation = { attemptId: params.attemptId, documentType: prepared.documentType, unit: unitIndex };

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
        pushStates(states, prepared, "reconciliation_required");
      } else {
        // A prior 'success' for this exact (document version, resolved
        // target, route) combination — idempotent skip, never re-uploaded.
        pushStates(states, prepared, "exported");
      }
      continue;
    }

    if (prepared.sources) {
      // Each file may already have gone to Zvoove on its own (before combined
      // PDFs, or while it was the only verified file). An uncertain one
      // blocks the pair (that file may be in Zvoove); two settled ones mean
      // the permit is already there — nothing is sent again. Exactly one
      // settled file: only the other one is sent (see below).
      const route = prepared.route;
      const legacy = await Promise.all(
        prepared.sources.map((source) =>
          findSettledDocumentExport({
            applicantDocumentId: source.documentId,
            sha256Checksum: source.sha256,
            resolvedResourceType: params.resolvedResourceType,
            resolvedResourceId: params.resolvedResourceId,
            documentRoute: route,
          }),
        ),
      );
      if (legacy.some((row) => row?.status === "reconciliation_required")) {
        issues.push({ documentType: prepared.documentType, outcome: "reconciliation_required" });
        prepared.sources.forEach((source, index) => {
          states.push({
            documentId: source.documentId,
            state: legacy[index]?.status === "reconciliation_required" ? "reconciliation_required" : "failed",
          });
        });
        continue;
      }
      if (legacy.every((row) => row?.status === "success")) {
        pushStates(states, prepared, "exported");
        continue;
      }
      if (legacy.some((row) => row?.status === "success")) {
        // Exactly one of the two files already went to Zvoove on its own (it
        // was the only verified file at the time). A combined PDF would send
        // its content a second time, so only the other file is sent, alone.
        const settledIndex = legacy.findIndex((row) => row?.status === "success");
        const remaining = prepared.sources[1 - settledIndex];
        states.push({ documentId: prepared.sources[settledIndex].documentId, state: "exported" });
        const single = await prepareDocument(
          params.applicantId,
          params.resolvedResourceType,
          { documentType: prepared.documentType, documentId: remaining.documentId },
          issues,
          states,
        );
        if (!single) {
          continue;
        }
        prepared = single;
      }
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
    // The guard (a content comparison against what zvoove already holds) runs before an upload when an earlier attempt
    // for this exact document may have left a file there, AND for any applicant whose earlier exports went to another
    // zvoove target: that record may have carried its files over, whether or not this document was ever sent before.
    const needsGuard = (await hasPriorUploadAttempt(retryKey)) || (await hasOtherTargetEvidence());
    const timeLeft = claimDeadline - Date.now();
    if (timeLeft < workAllowance + (needsGuard ? MIN_PRESENCE_CHECK_MS : 0)) {
      // Not enough claim lifetime left to finish this document safely.
      console.error("zvoove_document_export_deferred", {
        documentType: prepared.documentType,
        reason: "claim_time_budget",
        ...correlationFields(correlation),
      });
      issues.push({ documentType: prepared.documentType, outcome: "failed", reason: "claim_time_budget" });
      pushStates(states, prepared, "failed");
      continue;
    }

    if (needsGuard) {
      let presence: Awaited<ReturnType<typeof verifyRemoteDocumentPresence>>;
      try {
        presence = await verifyRemoteDocumentPresence({
        listFiles:
          params.resolvedResourceType === "candidate"
            ? (onFailure) => listCandidateFileIdentities(params.resolvedResourceId, onFailure)
            : // Every listed file must be comparable by content: anything else is not an unambiguous inspection.
              (onFailure) => listEmployeeDocuments(params.resolvedResourceId, onFailure, { requireComparable: true }),
        expectedSha256: prepared.contentChecksum,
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
          ...sourceEvidence(prepared),
        });
        const adoptedState: DocumentExportState = recorded.recorded ? "exported" : "reconciliation_required";
        pushStates(states, prepared, adoptedState);
        if (adoptedState !== "exported") {
          issues.push({ documentType: prepared.documentType, outcome: "reconciliation_required" });
        }
        continue;
      }

      if (presence.outcome === "unknown") {
        logPresenceUnknown({ purpose: "retry_guard", presence, correlation });
        // Nothing was uploaded. When the list itself failed and the cause was observed, keep why (code, status, list
        // issue) with the document, as a failed attempt at the listing stage: it is retryable and does not count as an
        // upload attempt. An inconclusive check without an observed cause records nothing.
        if (presence.reason === "listing_failed" && presence.failure) {
          await recordDocumentExportResult({
            claimToken: params.claimToken,
            applicantId: params.applicantId,
            applicantDocumentId: prepared.documentId,
            sha256Checksum: prepared.checksum,
            resolvedResourceType: params.resolvedResourceType,
            resolvedResourceId: params.resolvedResourceId,
            documentRoute: prepared.route,
            status: "failed",
            failureStage: "file_listing",
            ...persistedListFailure(presence.failure),
            fileSizeBytes: prepared.expectedSize,
            ...sourceEvidence(prepared),
          });
        }
        issues.push({ documentType: prepared.documentType, outcome: "failed", reason: "presence_unknown", failureStage: "file_listing" });
        pushStates(states, prepared, "failed");
        continue;
      }
    }

    const { state, reason, failureStage } =
      params.resolvedResourceType === "candidate"
        ? await exportAsCandidate(params, prepared, correlation)
        : await exportAsEmployee(params, prepared, correlation);

    pushStates(states, prepared, state);
    if (state === "exported") {
      newlyExportedCount += 1;
    }
    if (state !== "exported") {
      issues.push({ documentType: prepared.documentType, outcome: state, ...(reason ? { reason } : {}), ...(failureStage ? { failureStage } : {}) });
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
    attemptId: params.attemptId,
  });
  newlyExportedCount += receiptStep.newlyExportedCount;
  if (receiptStep.issue) {
    issues.push(receiptStep.issue);
  }

  return issues.length > 0 ? { outcome: "issues", issues, states, newlyExportedCount } : { outcome: "clear", states, newlyExportedCount };
}

type ExportAttemptResult = { state: DocumentExportState; reason?: DocumentIssueReason; failureStage?: DocumentFailureStage };

/** Office-safe reason for an adapter outcome (never the raw code or response). */
function attemptResult(
  adapterResult:
    | { outcome: "success" }
    | { outcome: "failed"; errorCode?: ZvooveErrorCode; errorHttpStatus?: number; failureStage: DocumentFailureStage; failureDetail?: ListIssue }
    | { outcome: "reconciliation_required"; failureStage: DocumentFailureStage },
): ExportAttemptResult {
  if (adapterResult.outcome === "success") {
    return { state: "exported" };
  }
  return { state: adapterResult.outcome, ...reasonForAdapterOutcome(adapterResult) };
}

async function exportAsCandidate(
  params: { claimToken: string; applicantId: string; resolvedResourceType: "candidate" | "employee"; resolvedResourceId: string },
  prepared: PreparedDocument,
  correlation: DocumentLogCorrelation,
): Promise<ExportAttemptResult> {
  const adapterResult = await exportDocumentToCandidate({
    candidateResourceId: params.resolvedResourceId,
    kontaktType: prepared.route as CandidateKontaktType,
    fileBuffer: prepared.bytes,
    filename: prepared.filename,
    mimeType: prepared.mimeType,
    expectedSha256: prepared.contentChecksum,
    correlation,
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
    ...sourceEvidence(prepared),
  });

  if (!recorded.recorded) {
    // The adapter's outcome is known but could not be durably audited —
    // never silently treated as success regardless of what the adapter
    // itself reported.
    return { state: "reconciliation_required", reason: "uncertain" };
  }

  return attemptResult(adapterResult);
}

async function exportAsEmployee(
  params: { claimToken: string; applicantId: string; resolvedResourceType: "candidate" | "employee"; resolvedResourceId: string },
  prepared: PreparedDocument,
  correlation: DocumentLogCorrelation,
): Promise<ExportAttemptResult> {
  const adapterResult = await exportDocumentToEmployee({
    employeeResourceId: params.resolvedResourceId,
    fileBuffer: prepared.bytes,
    filename: prepared.filename,
    mimeType: prepared.mimeType,
    expectedSha256: prepared.contentChecksum,
    correlation,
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
          ...(adapterResult.outcome === "failed" && adapterResult.failureDetail ? { failureDetail: adapterResult.failureDetail } : {}),
          ...(adapterResult.outcome === "reconciliation_required"
            ? { zvooveContactId: adapterResult.zvooveContactId, zvooveContactDbId: adapterResult.zvooveContactDbId }
            : {}),
        }),
    fileSizeBytes: prepared.expectedSize,
    ...sourceEvidence(prepared),
  });

  if (!recorded.recorded) {
    return { state: "reconciliation_required", reason: "uncertain" };
  }

  return attemptResult(adapterResult);
}
