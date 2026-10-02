import "server-only";
import { evaluateDocumentEligibility } from "./document-eligibility";
import { candidateKontaktTypeFor, employeeDocumentRouteFor, type CandidateKontaktType } from "./document-routing";
import { downloadDocumentBytes, loadStoredDocument, sha256Hex } from "./document-bytes";
import { exportDocumentToCandidate } from "./candidate-document-adapter";
import { exportDocumentToEmployee } from "./employee-document-adapter";
import {
  findSettledDocumentExport,
  getApplicantDocumentsForExport,
  getLohnRejectedDocumentIds,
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
};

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

  return {
    documentType: doc.documentType,
    documentId: doc.documentId,
    route,
    checksum: sha256Hex(bytes),
    bytes,
    filename: stored.originalFilename,
    mimeType: stored.mimeType,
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
      : { errorCode: adapterResult.errorCode, errorHttpStatus: adapterResult.errorHttpStatus }),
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
      : { errorCode: adapterResult.errorCode, errorHttpStatus: adapterResult.errorHttpStatus }),
  });

  if (!recorded.recorded) {
    return "reconciliation_required";
  }

  return adapterResult.outcome === "success" ? "exported" : adapterResult.outcome;
}
