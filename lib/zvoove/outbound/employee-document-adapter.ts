import "server-only";
import { zvooveGet, zvooveGetBinary, zvoovePostMultipart } from "../http-client";
import { isAmbiguousZvooveError, type ZvooveErrorCode } from "../errors";
import { transferTimeoutMs } from "../transfer-timeout";
import { reconcileAmbiguousWrite } from "./ambiguous-write";
import { sha256Hex } from "./document-bytes";
import type { DocumentFailureStage } from "./errors";
import type { RemoteFileIdentity } from "./document-presence";
import {
  employeeDocumentsPagedResponseSchema,
  uploadEmployeeFileResponseSchema,
  type EmployeeDocumentEntry,
} from "./schemas/employee-document";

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

type IdentityPair = { contactId: number; contactDbId: number };

function toIdentity(entry: EmployeeDocumentEntry): IdentityPair | null {
  if (entry.contactId === null || entry.contactId === undefined || entry.contactDbId === null || entry.contactDbId === undefined) {
    return null;
  }
  return { contactId: entry.contactId, contactDbId: entry.contactDbId };
}

export async function listEmployeeDocuments(employeeResourceId: string): Promise<RemoteFileIdentity[] | null> {
  const result = await zvooveGet(`/temp-staffing-de/v5/employees/${encodeURIComponent(employeeResourceId)}/documents`);
  if (!result.success) {
    return null;
  }
  const parsed = employeeDocumentsPagedResponseSchema.safeParse(result.data);
  if (!parsed.success) {
    return null;
  }
  return parsed.data.data.map(toIdentity).filter((identity): identity is IdentityPair => identity !== null);
}

async function downloadAndMatches(
  contactId: number,
  contactDbId: number,
  expectedSha256: string,
  expectedBytes: number,
): Promise<boolean | null> {
  const result = await zvooveGetBinary(`/temp-staffing-de/v1/documents/${contactId}/${contactDbId}/content`, {
    timeoutMs: transferTimeoutMs(expectedBytes),
  });
  if (!result.success) {
    return null;
  }
  return sha256Hex(result.data) === expectedSha256;
}

export type EmployeeDocumentExportResult =
  | { outcome: "success"; zvooveContactId: number; zvooveContactDbId: number }
  | { outcome: "failed"; errorCode?: ZvooveErrorCode; errorHttpStatus?: number; failureStage: DocumentFailureStage }
  | {
      outcome: "reconciliation_required";
      errorCode?: ZvooveErrorCode;
      errorHttpStatus?: number;
      failureStage: DocumentFailureStage;
      /** Present when the upload answered with a file identity whose content was not confirmed (stage file_readback). */
      zvooveContactId?: number;
      zvooveContactDbId?: number;
    };

export async function exportDocumentToEmployee(params: {
  employeeResourceId: string;
  fileBuffer: Buffer;
  filename: string;
  mimeType: string;
  expectedSha256: string;
}): Promise<EmployeeDocumentExportResult> {
  const before = await listEmployeeDocuments(params.employeeResourceId);
  if (before === null) {
    return { outcome: "failed", failureStage: "file_listing" };
  }

  const uploadResult = await zvoovePostMultipart(
    `/temp-staffing-de/v1/employees/${encodeURIComponent(params.employeeResourceId)}/files`,
    {},
    { buffer: params.fileBuffer, filename: params.filename, mimeType: params.mimeType },
    "File",
  );

  const reconcileUpload = async (triggerErrorCode: ZvooveErrorCode, triggerHttpStatus?: number): Promise<EmployeeDocumentExportResult> => {
    const reconciled = await reconcileAmbiguousWrite<IdentityPair, IdentityPair>({
      before,
      keyOf: (identity) => `${identity.contactId}#${identity.contactDbId}`,
      listCurrent: () => listEmployeeDocuments(params.employeeResourceId),
      verify: (identity) => downloadAndMatches(identity.contactId, identity.contactDbId, params.expectedSha256, params.fileBuffer.length),
      identityOf: (identity) => identity,
    });
    if (reconciled.outcome === "success") {
      return { outcome: "success", zvooveContactId: reconciled.identity.contactId, zvooveContactDbId: reconciled.identity.contactDbId };
    }
    return { outcome: "reconciliation_required", errorCode: triggerErrorCode, errorHttpStatus: triggerHttpStatus, failureStage: "file_upload" };
  };

  if (!uploadResult.success) {
    if (isAmbiguousZvooveError(uploadResult.error)) {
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

  const matches = await downloadAndMatches(
    parsedUpload.data.contactId,
    parsedUpload.data.contactDbId,
    params.expectedSha256,
    params.fileBuffer.length,
  );
  if (matches === true) {
    return { outcome: "success", zvooveContactId: parsedUpload.data.contactId, zvooveContactDbId: parsedUpload.data.contactDbId };
  }

  // Checksum mismatch or a failed content-read after an otherwise-
  // definitive upload response — see the candidate adapter's identical
  // reasoning for reusing "invalid_response" here (Ticket T11.1).
  // The upload answered with a file identity, so it is kept (see the
  // candidate adapter): the file exists and a recovery verifies exactly it.
  return {
    outcome: "reconciliation_required",
    errorCode: "invalid_response",
    failureStage: "file_readback",
    zvooveContactId: parsedUpload.data.contactId,
    zvooveContactDbId: parsedUpload.data.contactDbId,
  };
}
