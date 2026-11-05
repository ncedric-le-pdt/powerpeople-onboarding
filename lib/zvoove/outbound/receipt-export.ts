import "server-only";
import { loadVerifiedReceiptBytes } from "@/lib/receipt/receipt-service";
import { receiptFilename } from "@/lib/receipt/receipt-view";
import { exportDocumentToCandidate, listCandidateFileIdentities } from "./candidate-document-adapter";
import { exportDocumentToEmployee, listEmployeeDocuments } from "./employee-document-adapter";
import { RECOVERY_TIME_BUDGET_MS, verifyRemoteDocumentPresence } from "./document-presence";
import { correlationFields, type DocumentLogCorrelation } from "../failure-fields";
import { logPresenceUnknown } from "./diagnostic-log";
import { RECEIPT_KONTAKT_TYPE } from "./document-routing";
import { isReceiptKontaktCreationAllowed, isReceiptWriteAllowed, RECEIPT_DOCUMENT_ROUTE } from "./receipt-export-gate";
import {
  findSettledReceiptExport,
  getFinalizedReceiptForExport,
  hasPriorReceiptUploadAttempt,
  recordReceiptExportResult,
  type ReceiptExportKey,
} from "./receipt-export-rpc";
import { MIN_PRESENCE_CHECK_MS, documentWorkAllowanceMs } from "./document-export-budget";
import { reasonForAdapterOutcome } from "./issue-reasons";
import type { DocumentExportIssue, DocumentFailureStage, DocumentIssueReason } from "./errors";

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

function issueResult(outcome: "failed" | "reconciliation_required", reason: DocumentIssueReason, failureStage?: DocumentFailureStage): ReceiptStepResult {
  return { newlyExportedCount: 0, issue: { documentType: ISSUE_TYPE, outcome, reason, ...(failureStage ? { failureStage } : {}) } };
}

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
    return issueResult("failed", "upload_failed");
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
  // A closed gate is not a silent skip: Office shows the receipt as "blocked / not activated"
  // (receipt-transfer-state.ts), and this step returns nothing so the activation work, which has
  // not happened yet, cannot make every export of every applicant report an issue.
  if (!isReceiptWriteAllowed(params.resolvedResourceType, params.resolvedResourceId)) return NOTHING;

  const receipt = await getFinalizedReceiptForExport(params.applicantId, params.officeBranch);
  if (receipt === "error") return issueResult("failed", "upload_failed");
  // The gate is open and a receipt is expected, but it is not generated yet: reported, never skipped.
  if (receipt === "not_ready") return issueResult("failed", "receipt_not_ready");
  // No receipt at all: a legacy applicant who submitted before the receipt existed - none is required.
  if (receipt === null) return NOTHING;

  const failed = (reason: DocumentIssueReason, stage?: DocumentFailureStage): ReceiptStepResult => issueResult("failed", reason, stage);

  const verified = await loadVerifiedReceiptBytes(receipt.ref);
  if (!verified.ok) {
    console.error("zvoove_receipt_export_precheck_failed", { reason: verified.reason });
    return failed("source_unreadable", "precheck");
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
  if (settled === "error") return failed("upload_failed");
  if (settled) {
    return settled.status === "reconciliation_required" ? issueResult("reconciliation_required", "uncertain") : NOTHING;
  }

  const correlation: DocumentLogCorrelation = { attemptId: params.attemptId, documentType: ISSUE_TYPE };
  const needsGuard = await hasPriorReceiptUploadAttempt(key);
  const workAllowance = documentWorkAllowanceMs(bytes.length);
  const timeLeft = params.claimDeadlineMs - Date.now();
  if (timeLeft < workAllowance + (needsGuard ? MIN_PRESENCE_CHECK_MS : 0)) {
    console.error("zvoove_document_export_deferred", { documentType: ISSUE_TYPE, reason: "claim_time_budget", ...correlationFields(correlation) });
    return failed("claim_time_budget");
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
      return recorded.recorded ? NOTHING : issueResult("reconciliation_required", "uncertain");
    }
    if (presence.outcome === "unknown") {
      logPresenceUnknown({ purpose: "receipt_retry_guard", presence, correlation });
      return failed("presence_unknown", "file_listing");
    }
  }

  // Re-checked immediately before the write (the checks above include a Zvoove read and can take
  // time): the retry path after a possibly-landed upload ends here too, so no new write bypasses it.
  if (!isReceiptWriteAllowed(params.resolvedResourceType, params.resolvedResourceId)) return NOTHING;

  const filename = receiptFilename(receipt.ref.submittedAt);
  const adapterResult =
    params.resolvedResourceType === "candidate"
      ? await exportDocumentToCandidate({
          candidateResourceId: params.resolvedResourceId,
          kontaktType: RECEIPT_KONTAKT_TYPE,
          allowKontaktCreate: isReceiptKontaktCreationAllowed(),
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

  // Reuse-only mode and no PE Kontakt to reuse: nothing was written, so there is nothing to audit
  // and nothing to report as an export issue. The ordinary documents already transferred are not
  // turned into an incomplete export by a destination that does not exist yet; Office sees the
  // receipt's own status (receipt-transfer-state.ts: "existing_kontakt_only").
  if (
    params.resolvedResourceType === "candidate" &&
    !isReceiptKontaktCreationAllowed() &&
    adapterResult.outcome === "failed" &&
    adapterResult.failureStage === "contact_create"
  ) {
    console.warn("zvoove_receipt_export_no_pe_kontakt", { creationVerified: false });
    return NOTHING;
  }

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
    return issueResult("reconciliation_required", "uncertain");
  }
  if (adapterResult.outcome === "success") return { newlyExportedCount: 1, issue: null };
  const { reason, failureStage } = reasonForAdapterOutcome(adapterResult);
  return issueResult(adapterResult.outcome, reason, failureStage);
}
