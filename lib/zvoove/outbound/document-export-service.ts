import "server-only";
import { evaluateDocumentEligibility } from "./document-eligibility";
import { candidateKontaktTypeFor, employeeDocumentRouteFor, type CandidateKontaktType } from "./document-routing";
import { downloadDocumentBytes, loadStoredDocument, sha256Hex } from "./document-bytes";
import { exportDocumentToCandidate } from "./candidate-document-adapter";
import { exportDocumentToEmployee } from "./employee-document-adapter";
import { findSettledDocumentExport, getApplicantDocumentsForExport, recordDocumentExportResult } from "./document-export-rpc";
import type { DocumentExportIssue } from "./errors";

/**
 * Ticket T11's document-export phase — the single unified export's second
 * half, run after the structured phase resolves (success or
 * already_current) and before finalize. Never runs at all if the
 * structured phase itself failed; never runs a document past the
 * required-document gate already enforced inside
 * zvoove_export_acquire_claim (this function re-reads current document
 * state independently regardless, since eligibility can only be computed
 * from a fresh read, not carried over from claim-acquire time).
 */
export type DocumentPhaseResult =
  | { outcome: "clear" }
  | { outcome: "issues"; issues: DocumentExportIssue[] }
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
): Promise<PreparedDocument | null> {
  const route = resolvedResourceType === "candidate" ? candidateKontaktTypeFor(doc.documentType) : employeeDocumentRouteFor(doc.documentType);
  if (route === null) {
    return null;
  }

  const stored = await loadStoredDocument(applicantId, doc.documentId);
  if (!stored) {
    issues.push({ documentType: doc.documentType, outcome: "failed" });
    return null;
  }

  const bytes = await downloadDocumentBytes(stored.storagePath);
  if (!bytes) {
    issues.push({ documentType: doc.documentType, outcome: "failed" });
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
 * through export-service.ts's finalizeStructuredSuccess into
 * exportApplicantToZvoove's own top-level catch, which finalizes as a
 * blanket 'failed'. That would be actively misleading whenever this
 * phase runs at all: by the time it starts, the structured phase has
 * already confirmed success/already_current against the real Zvoove
 * API, and a document upload may have genuinely already landed before
 * the exception occurred — collapsing all of that to 'failed' would
 * hide a real write behind a status that looks like nothing happened.
 * Every internal error is instead converted to `phase_error`, which
 * finalizes as 'partial_success' (never 'success'/'already_current',
 * so 'exported' can still never fire on an unresolved document outcome)
 * and remains a visible, non-final Office condition.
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

  const eligibility = evaluateDocumentEligibility(documents);
  if (!eligibility.eligible) {
    // Defense in depth only — zvoove_export_acquire_claim's own
    // required-document gate already prevents a claim from ever being
    // acquired in this state, so this branch should be unreachable in
    // normal operation.
    return {
      outcome: "issues",
      issues: eligibility.blockedDocumentTypes.map((documentType) => ({ documentType, outcome: "failed" as const })),
    };
  }

  const issues: DocumentExportIssue[] = [];

  for (const doc of eligibility.toExport) {
    const prepared = await prepareDocument(params.applicantId, params.resolvedResourceType, doc, issues);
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
        issues.push({ documentType: prepared.documentType, outcome: "reconciliation_required" });
      }
      // A prior 'success' for this exact (document version, resolved
      // target, route) combination — idempotent skip, never re-uploaded.
      continue;
    }

    const issue =
      params.resolvedResourceType === "candidate"
        ? await exportAsCandidate(params, prepared)
        : await exportAsEmployee(params, prepared);

    if (issue) {
      issues.push(issue);
    }
  }

  return issues.length > 0 ? { outcome: "issues", issues } : { outcome: "clear" };
}

async function exportAsCandidate(
  params: { claimToken: string; applicantId: string; resolvedResourceType: "candidate" | "employee"; resolvedResourceId: string },
  prepared: PreparedDocument,
): Promise<DocumentExportIssue | null> {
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
    return { documentType: prepared.documentType, outcome: "reconciliation_required" };
  }

  return adapterResult.outcome === "success" ? null : { documentType: prepared.documentType, outcome: adapterResult.outcome };
}

async function exportAsEmployee(
  params: { claimToken: string; applicantId: string; resolvedResourceType: "candidate" | "employee"; resolvedResourceId: string },
  prepared: PreparedDocument,
): Promise<DocumentExportIssue | null> {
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
    return { documentType: prepared.documentType, outcome: "reconciliation_required" };
  }

  return adapterResult.outcome === "success" ? null : { documentType: prepared.documentType, outcome: adapterResult.outcome };
}
