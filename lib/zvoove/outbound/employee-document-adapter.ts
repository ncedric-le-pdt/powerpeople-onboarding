import "server-only";
import { exceedsExportLimit } from "./export-size-limit";
import { zvoovePostMultipart } from "../http-client";
import { isAmbiguousZvooveError, type ZvooveErrorCode } from "../errors";
import { failureFields, persistedListFailure, type DocumentLogCorrelation, type ListIssue, type ZvooveFailureFields } from "../failure-fields";
import { transferTimeoutMs } from "../transfer-timeout";
import { reconcileAmbiguousWrite } from "./ambiguous-write";
import { readbackMatches } from "./document-readback";
import {
  logDocumentExportOutcome,
  logDocumentListFolded,
  logDocumentReadFailure,
  logDocumentWriteFailure,
  logReadbackUnconfirmed,
  logReconciliationSummary,
} from "./diagnostic-log";
import type { DocumentFailureStage } from "./errors";
import type { ListFailureSink, RemoteFileIdentity } from "./document-presence";
import { uploadEmployeeFileResponseSchema } from "./schemas/employee-document";
import { readEmployeeDocumentListing, type DocumentIdentity, type EmployeeDocumentListResult } from "./employee-document-list";

/**
 * Ticket T11 employee document adapter — direct file upload, no Kontakt
 * concept at all (OpenAPI-confirmed contract: POST
 * /temp-staffing-de/v1/employees/{id}/files). Reconciliation follows the
 * exact same fail-closed before/after-diff principle as the candidate
 * adapter, using the employee document list
 * (GET /temp-staffing-de/v5/employees/{id}/documents) as the diff source
 * and the same shared content-read endpoint for checksum verification.
 *
 * OpenAPI-confirmed, not yet live-proven: no employee upload or list call
 * has been executed against production. Per this ticket's own
 * architecture report, this path requires its own dedicated, separately-
 * approved live validation before being relied on for a real export —
 * mirroring the PA (identity_document) Kontakt-type's own validation
 * gate on the candidate side. It is implemented in full here, not
 * stubbed, per explicit instruction not to add a special bypass.
 */

type IdentityPair = DocumentIdentity;

type EmployeeListResult = EmployeeDocumentListResult;

// Complete, all-pages read (see employee-document-list.ts): zero-based paging, validated metadata, fail-closed. A
// failed or inconsistent read is NEVER partial data: before an upload it means no upload, after an uncertain upload
// it means reconciliation_required.
async function listEmployeeDocumentsChecked(
  employeeResourceId: string,
  correlation?: DocumentLogCorrelation,
  options: { requireComparable?: boolean } = {},
): Promise<EmployeeListResult> {
  const result = await readEmployeeDocumentListing(employeeResourceId);
  if (!result.ok) return result;
  const { listing } = result;
  // A comparison by content needs every listed file to be comparable. A row without contactId/contactDbId cannot
  // be downloaded, so it could hide the very file being looked for: such a list is not an unambiguous inspection.
  if (options.requireComparable && listing.uncomparableRowCount > 0) {
    return { ok: false, failure: { errorCode: "invalid_response", listIssue: "uncomparable_records", listPage: 0 } };
  }
  // One row per file AND document group: say so (counts only) when a file occupies more than one row.
  if (listing.rowCount !== listing.files.length + listing.uncomparableRowCount) {
    logDocumentListFolded({
      route: EMPLOYEE_ROUTE,
      rows: listing.rowCount,
      files: listing.files.length,
      multiGroupFiles: listing.files.filter((file) => file.rows > 1).length,
      correlation,
    });
  }
  return { ok: true, data: listing.identities };
}

/**
 * `requireComparable`: for a list that decides whether a file may be uploaded (a content comparison), a row without a
 * usable file identity fails the read (`uncomparable_records`) instead of being skipped.
 */
export async function listEmployeeDocuments(
  employeeResourceId: string,
  onFailure?: ListFailureSink,
  options: { requireComparable?: boolean } = {},
): Promise<RemoteFileIdentity[] | null> {
  const result = await listEmployeeDocumentsChecked(employeeResourceId, undefined, options);
  if (!result.ok) {
    onFailure?.(result.failure);
    return null;
  }
  return result.data;
}

async function downloadAndMatches(
  contactId: number,
  contactDbId: number,
  expectedSha256: string,
  expectedBytes: number,
): Promise<{ matches: boolean | null; failure?: ZvooveFailureFields }> {
  const result = await readbackMatches(contactId, contactDbId, expectedSha256, transferTimeoutMs(expectedBytes));
  return result.match === null ? { matches: null, failure: result.failure } : { matches: result.match };
}

export type EmployeeDocumentExportResult =
  | { outcome: "success"; zvooveContactId: number; zvooveContactDbId: number }
  | { outcome: "failed"; errorCode?: ZvooveErrorCode; errorHttpStatus?: number; failureStage: DocumentFailureStage; failureDetail?: ListIssue }
  | {
      outcome: "reconciliation_required";
      errorCode?: ZvooveErrorCode;
      errorHttpStatus?: number;
      failureStage: DocumentFailureStage;
      /** Present when the upload answered with a file identity whose content was not confirmed (stage file_readback). */
      zvooveContactId?: number;
      zvooveContactDbId?: number;
    };

type EmployeeExportParams = {
  employeeResourceId: string;
  fileBuffer: Buffer;
  filename: string;
  mimeType: string;
  expectedSha256: string;
  /** Log correlation only (export attempt, document type, ordinal); never affects the export. */
  correlation?: DocumentLogCorrelation;
};

const EMPLOYEE_ROUTE = "employee_file";

export async function exportDocumentToEmployee(params: EmployeeExportParams): Promise<EmployeeDocumentExportResult> {
  const result = await exportDocumentToEmployeeUnlogged(params);
  if (result.outcome !== "success") {
    logDocumentExportOutcome({
      outcome: result.outcome,
      stage: result.failureStage,
      route: EMPLOYEE_ROUTE,
      errorCode: result.errorCode,
      httpStatus: result.errorHttpStatus,
      fileSizeBytes: params.fileBuffer.length,
      correlation: params.correlation,
    });
  }
  return result;
}

async function exportDocumentToEmployeeUnlogged(params: EmployeeExportParams): Promise<EmployeeDocumentExportResult> {
  // Backstop: nothing above the zvoove size limit is ever sent, whoever the caller is.
  if (exceedsExportLimit(params.fileBuffer.length)) {
    return { outcome: "failed", failureStage: "precheck" };
  }
  const beforeResult = await listEmployeeDocumentsChecked(params.employeeResourceId, params.correlation);
  if (!beforeResult.ok) {
    logDocumentReadFailure({ stage: "file_listing", route: EMPLOYEE_ROUTE, failure: beforeResult.failure, correlation: params.correlation });
    return { outcome: "failed", ...persistedListFailure(beforeResult.failure), failureStage: "file_listing" };
  }
  const before = beforeResult.data;

  const uploadResult = await zvoovePostMultipart(
    `/temp-staffing-de/v1/employees/${encodeURIComponent(params.employeeResourceId)}/files`,
    {},
    { buffer: params.fileBuffer, filename: params.filename, mimeType: params.mimeType },
    "File",
  );

  const reconcileUpload = async (triggerErrorCode: ZvooveErrorCode, triggerHttpStatus?: number): Promise<EmployeeDocumentExportResult> => {
    let listFailure: ZvooveFailureFields | undefined;
    let verifyFailure: ZvooveFailureFields | undefined;
    const reconciled = await reconcileAmbiguousWrite<IdentityPair, IdentityPair>({
      before,
      keyOf: (identity) => `${identity.contactId}#${identity.contactDbId}`,
      listCurrent: () => listEmployeeDocuments(params.employeeResourceId, (failure) => (listFailure = failure)),
      verify: async (identity) => {
        const check = await downloadAndMatches(identity.contactId, identity.contactDbId, params.expectedSha256, params.fileBuffer.length);
        verifyFailure = check.failure;
        return check.matches;
      },
      identityOf: (identity) => identity,
      onSummary: (summary) =>
        logReconciliationSummary({
          stage: "file_upload",
          route: EMPLOYEE_ROUTE,
          trigger: { errorCode: triggerErrorCode, httpStatus: triggerHttpStatus },
          summary,
          listFailure,
          verifyFailure,
          correlation: params.correlation,
        }),
    });
    if (reconciled.outcome === "success") {
      return { outcome: "success", zvooveContactId: reconciled.identity.contactId, zvooveContactDbId: reconciled.identity.contactDbId };
    }
    return { outcome: "reconciliation_required", errorCode: triggerErrorCode, errorHttpStatus: triggerHttpStatus, failureStage: "file_upload" };
  };

  if (!uploadResult.success) {
    const ambiguous = isAmbiguousZvooveError(uploadResult.error);
    logDocumentWriteFailure({
      stage: "employee_file_upload",
      route: EMPLOYEE_ROUTE,
      failure: failureFields(uploadResult.error),
      ambiguous,
      fileSizeBytes: params.fileBuffer.length,
      correlation: params.correlation,
    });
    if (ambiguous) {
      return reconcileUpload(uploadResult.error.code, uploadResult.error.status);
    }
    return { outcome: "failed", errorCode: uploadResult.error.code, errorHttpStatus: uploadResult.error.status, failureStage: "file_upload" };
  }

  const parsedUpload = uploadEmployeeFileResponseSchema.safeParse(uploadResult.data);
  if (!parsedUpload.success) {
    // No numeric status available — zvoovePostMultipart's success return
    // value never carries the 200/201/204 it validated against, only its
    // failure branch does (see the candidate adapter's identical note).
    return reconcileUpload("invalid_response");
  }

  const readback = await downloadAndMatches(
    parsedUpload.data.contactId,
    parsedUpload.data.contactDbId,
    params.expectedSha256,
    params.fileBuffer.length,
  );
  if (readback.matches === true) {
    return { outcome: "success", zvooveContactId: parsedUpload.data.contactId, zvooveContactDbId: parsedUpload.data.contactDbId };
  }

  // Checksum mismatch or a failed content-read after an otherwise-
  // definitive upload response — see the candidate adapter's identical
  // reasoning for reusing "invalid_response" here (Ticket T11.1).
  // The upload answered with a file identity, so it is kept (see the
  // candidate adapter): the file exists and a recovery verifies exactly it.
  logReadbackUnconfirmed({
    stage: "file_readback",
    route: EMPLOYEE_ROUTE,
    reason: readback.matches === null ? "verify_unreadable" : "checksum_mismatch",
    failure: readback.failure,
    correlation: params.correlation,
  });
  return {
    outcome: "reconciliation_required",
    errorCode: "invalid_response",
    failureStage: "file_readback",
    zvooveContactId: parsedUpload.data.contactId,
    zvooveContactDbId: parsedUpload.data.contactDbId,
  };
}
