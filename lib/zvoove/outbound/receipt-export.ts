import "server-only";
import { loadVerifiedReceiptBytes } from "@/lib/receipt/receipt-service";
import { receiptFilename } from "@/lib/receipt/receipt-view";
import { exportDocumentToCandidate, listCandidateFileIdentities } from "./candidate-document-adapter";
import { exportDocumentToEmployee, listEmployeeDocuments } from "./employee-document-adapter";
import { RECOVERY_TIME_BUDGET_MS, verifyRemoteDocumentPresence } from "./document-presence";
import { correlationFields, type DocumentLogCorrelation } from "../failure-fields";
import { logPresenceUnknown } from "./diagnostic-log";
import { RECEIPT_KONTAKT_TYPE } from "./document-routing";
import { isReceiptExportEnabled, RECEIPT_DOCUMENT_ROUTE } from "./receipt-export-gate";
import {
  findSettledReceiptExport,
  getFinalizedReceiptForExport,
  hasPriorReceiptUploadAttempt,
  recordReceiptExportResult,
  type ReceiptExportKey,
} from "./receipt-export-rpc";
import { MIN_PRESENCE_CHECK_MS, documentWorkAllowanceMs } from "./document-export-budget";
import type { DocumentExportIssue } from "./errors";

/**
 * Receipt step of the document-export phase: after the applicant's documents, the same Office-
 * triggered export also transfers the Einreichungsnachweis as Kontakt type PE / subject PE - IF the
 * gate (receipt-export-gate.ts) is open. Everything else mirrors the document path exactly:
 *
 *   - exact-key idempotency: (receipt, content checksum, target, route) settled -> never re-sent;
 *     a settled 'reconciliation_required' stays blocked from automatic retry and is an issue
 *   - a retry after a possibly-landed upload first reads Zvoove; a byte-identical remote copy is
 *     adopted, an unreadable listing sends nothing
 *   - the claim's time budget is respected; what does not fit is not attempted
 *   - an uncertain outcome is recorded 'reconciliation_required' and never retried blindly
 *   - the bytes are read back from private storage and verified against the receipt's recorded
 *     SHA-256 before anything leaves; the recorded checksum is that same value (the database
 *     refuses any other)
 *
 * The receipt is not an applicant document, so it follows none of the document eligibility rules
 * (verified / Lohn-rejected): its only precondition is a finalized receipt. Never throws.
 */
export type ReceiptStepResult = {
  /** 1 when this run sent the receipt to Zvoove. */
  newlyExportedCount: 0 | 1;
  issue: DocumentExportIssue | null;
};

// Only the candidate path has a Kontakt; an employee-resolved result never carries one.
function kontaktIdOf(result: object): { zvooveKontaktId?: number } {
  const id = (result as { zvooveKontaktId?: unknown }).zvooveKontaktId;
  return typeof id === "number" ? { zvooveKontaktId: id } : {};
}

const NOTHING: ReceiptStepResult = { newlyExportedCount: 0, issue: null };
const ISSUE_TYPE = "submission_receipt";

export async function runReceiptExportStep(params: {
  claimToken: string;
  applicantId: string;
  officeBranch: string;
  resolvedResourceType: "candidate" | "employee";
  resolvedResourceId: string;
  claimDeadlineMs: number;
  /** Export attempt id, for log correlation only. */
  attemptId?: string | null;
}): Promise<ReceiptStepResult> {
  try {
    return await runReceiptExportStepUnsafe(params);
  } catch (err) {
    console.error("zvoove_receipt_export_unexpected_error", { message: err instanceof Error ? err.name : "UNKNOWN" });
    return { newlyExportedCount: 0, issue: { documentType: ISSUE_TYPE, outcome: "failed" } };
  }
}

async function runReceiptExportStepUnsafe(params: {
  claimToken: string;
  applicantId: string;
  officeBranch: string;
  resolvedResourceType: "candidate" | "employee";
  resolvedResourceId: string;
  claimDeadlineMs: number;
  attemptId?: string | null;
}): Promise<ReceiptStepResult> {
  if (!isReceiptExportEnabled(params.resolvedResourceType)) return NOTHING;

  const receipt = await getFinalizedReceiptForExport(params.applicantId, params.officeBranch);
  if (receipt === "error") return { newlyExportedCount: 0, issue: { documentType: ISSUE_TYPE, outcome: "failed" } };
  if (receipt === null) return NOTHING;

  const failed: ReceiptStepResult = { newlyExportedCount: 0, issue: { documentType: ISSUE_TYPE, outcome: "failed" } };

  const verified = await loadVerifiedReceiptBytes(receipt.ref);
  if (!verified.ok) {
    console.error("zvoove_receipt_export_precheck_failed", { reason: verified.reason });
    return failed;
  }
  const bytes = verified.bytes;
  const key: ReceiptExportKey = {
    submissionReceiptId: receipt.ref.receiptId,
    sha256Checksum: receipt.ref.pdfSha256,
    resolvedResourceType: params.resolvedResourceType,
    resolvedResourceId: params.resolvedResourceId,
    documentRoute: RECEIPT_DOCUMENT_ROUTE,
  };

  const settled = await findSettledReceiptExport(key);
  if (settled === "error") return failed;
  if (settled) {
    return settled.status === "reconciliation_required"
      ? { newlyExportedCount: 0, issue: { documentType: ISSUE_TYPE, outcome: "reconciliation_required" } }
      : NOTHING;
  }

  const correlation: DocumentLogCorrelation = { attemptId: params.attemptId, documentType: ISSUE_TYPE };
  const needsGuard = await hasPriorReceiptUploadAttempt(key);
  const workAllowance = documentWorkAllowanceMs(bytes.length);
  const timeLeft = params.claimDeadlineMs - Date.now();
  if (timeLeft < workAllowance + (needsGuard ? MIN_PRESENCE_CHECK_MS : 0)) {
    console.error("zvoove_document_export_deferred", { documentType: ISSUE_TYPE, reason: "claim_time_budget", ...correlationFields(correlation) });
    return failed;
  }

  if (needsGuard) {
    let presence: Awaited<ReturnType<typeof verifyRemoteDocumentPresence>>;
    try {
      presence = await verifyRemoteDocumentPresence({
        listFiles:
          params.resolvedResourceType === "candidate"
            ? (onFailure) => listCandidateFileIdentities(params.resolvedResourceId, onFailure)
            : (onFailure) => listEmployeeDocuments(params.resolvedResourceId, onFailure),
        expectedSha256: key.sha256Checksum,
        expectedBytes: bytes.length,
        timeBudgetMs: Math.min(RECOVERY_TIME_BUDGET_MS, timeLeft - workAllowance),
      });
    } catch {
      presence = { outcome: "unknown", reason: "listing_failed" };
    }

    if (presence.outcome === "found") {
      const recorded = await recordReceiptExportResult({
        ...key,
        claimToken: params.claimToken,
        applicantId: params.applicantId,
        status: "success",
        zvooveContactId: presence.file.contactId,
        zvooveContactDbId: presence.file.contactDbId,
        fileSizeBytes: bytes.length,
      });
      return recorded.recorded
        ? NOTHING
        : { newlyExportedCount: 0, issue: { documentType: ISSUE_TYPE, outcome: "reconciliation_required" } };
    }
    if (presence.outcome === "unknown") {
      logPresenceUnknown({ purpose: "receipt_retry_guard", presence, correlation });
      return failed;
    }
  }

  const filename = receiptFilename(receipt.ref.submittedAt);
  const adapterResult =
    params.resolvedResourceType === "candidate"
      ? await exportDocumentToCandidate({
          candidateResourceId: params.resolvedResourceId,
          kontaktType: RECEIPT_KONTAKT_TYPE,
          fileBuffer: bytes,
          filename,
          mimeType: "application/pdf",
          expectedSha256: key.sha256Checksum,
          correlation,
        })
      : await exportDocumentToEmployee({
          employeeResourceId: params.resolvedResourceId,
          fileBuffer: bytes,
          filename,
          mimeType: "application/pdf",
          expectedSha256: key.sha256Checksum,
          correlation,
        });

  const recorded = await recordReceiptExportResult({
    ...key,
    claimToken: params.claimToken,
    applicantId: params.applicantId,
    status: adapterResult.outcome,
    ...(adapterResult.outcome === "success"
      ? {
          zvooveContactId: adapterResult.zvooveContactId,
          zvooveContactDbId: adapterResult.zvooveContactDbId,
          ...kontaktIdOf(adapterResult),
        }
      : {
          errorCode: adapterResult.errorCode,
          errorHttpStatus: adapterResult.errorHttpStatus,
          failureStage: adapterResult.failureStage,
          ...(adapterResult.outcome === "reconciliation_required"
            ? {
                zvooveContactId: adapterResult.zvooveContactId,
                zvooveContactDbId: adapterResult.zvooveContactDbId,
                ...kontaktIdOf(adapterResult),
              }
            : {}),
        }),
    fileSizeBytes: bytes.length,
  });

  if (!recorded.recorded) {
    // The outcome is known but could not be durably audited: never treated as success.
    return { newlyExportedCount: 0, issue: { documentType: ISSUE_TYPE, outcome: "reconciliation_required" } };
  }
  if (adapterResult.outcome === "success") return { newlyExportedCount: 1, issue: null };
  return { newlyExportedCount: 0, issue: { documentType: ISSUE_TYPE, outcome: adapterResult.outcome } };
}
