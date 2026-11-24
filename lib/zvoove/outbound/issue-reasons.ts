import type { ZvooveErrorCode } from "../errors";
import type { DocumentFailureStage, DocumentIssueReason } from "./errors";

// Office-safe reason for a document / receipt upload that did not settle,
// derived from the adapter outcome. Closed vocabulary: the raw error code and
// HTTP status never leave the server.

const DEFINITIVE_UPLOAD_REJECTIONS: ReadonlySet<number> = new Set([400, 413, 415, 422]);

export function reasonForAdapterOutcome(adapterResult:
  | { outcome: "failed"; errorCode?: ZvooveErrorCode; errorHttpStatus?: number; failureStage: DocumentFailureStage }
  | { outcome: "reconciliation_required"; failureStage: DocumentFailureStage },
): { reason: DocumentIssueReason; failureStage: DocumentFailureStage } {
  if (adapterResult.outcome === "reconciliation_required") {
    return { reason: "uncertain", failureStage: adapterResult.failureStage };
  }
  if (adapterResult.failureStage === "precheck") {
    // The adapters stop before any zvoove call only for a file above the size limit.
    return { reason: "too_large", failureStage: "precheck" };
  }
  if (adapterResult.errorCode === "configuration_error") {
    // The zvoove connection or the Kontakt operator is not configured: the destination cannot be used.
    return { reason: "destination_not_configured", failureStage: adapterResult.failureStage };
  }
  // A 4xx on a READ (the document/Kontakt listing) is not an upload rejection; only a write stage can be one.
  const rejected =
    adapterResult.failureStage !== "file_listing" &&
    adapterResult.failureStage !== "contact_lookup" &&
    adapterResult.errorHttpStatus !== undefined &&
    DEFINITIVE_UPLOAD_REJECTIONS.has(adapterResult.errorHttpStatus);
  return { reason: rejected ? "upload_rejected" : "upload_failed", failureStage: adapterResult.failureStage };
}
