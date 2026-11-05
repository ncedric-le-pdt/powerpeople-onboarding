import "server-only";
import { exceedsExportLimit } from "./export-size-limit";
import { getZvooveContactOperatorId } from "../config";
import { zvooveGet, zvoovePostJson, zvoovePostMultipart } from "../http-client";
import { isAmbiguousZvooveError, type ZvooveError, type ZvooveErrorCode } from "../errors";
import { failureFields, type DocumentLogCorrelation, type ZvooveFailureFields } from "../failure-fields";
import { transferTimeoutMs } from "../transfer-timeout";
import { reconcileAmbiguousWrite } from "./ambiguous-write";
import { readbackMatches } from "./document-readback";
import {
  logDocumentExportOutcome,
  logDocumentReadFailure,
  logDocumentWriteFailure,
  logReadbackUnconfirmed,
  logReconciliationSummary,
} from "./diagnostic-log";
import type { DocumentFailureStage } from "./errors";
import type { ListFailureSink, RemoteFileIdentity } from "./document-presence";
import { RECEIPT_KONTAKT_TYPE, type AnyKontaktType } from "./document-routing";
import {
  candidateContactCreateResponseSchema,
  candidateContactFileListSchema,
  candidateContactListSchema,
  uploadCandidateContactFileResponseSchema,
  type ZvooveCandidateContact,
  type ZvooveCandidateContactFile,
} from "./schemas/candidate-contact";

/**
 * Ticket T11 candidate document adapter — Kontakt reuse/create + file
 * upload + checksum verification, with fail-closed reconciliation on any
 * ambiguous write. Kontakt reuse policy (architecture-locked): reuse a
 * Kontakt of the target type indefinitely once it exists; never create a
 * second Kontakt of the same type for the same candidate merely because
 * the underlying document changed or this is a later attempt; never
 * auto-delete a historical Zvoove file.
 */

type ListFailure = { errorCode: ZvooveErrorCode; errorHttpStatus?: number; fields: ZvooveFailureFields };
type ListResult<T> = { ok: true; data: T[] } | { ok: false; failure: ListFailure };

function failureOf(error: ZvooveError): ListFailure {
  return { errorCode: error.code, ...(error.status !== undefined ? { errorHttpStatus: error.status } : {}), fields: failureFields(error) };
}

// A 2xx list body that did not match the schema: no HTTP failure to report.
const INVALID_LIST_BODY: ListFailure = { errorCode: "invalid_response", fields: { errorCode: "invalid_response" } };

/** The persisted result shape carries only code and status; the rest of a ListFailure is for logs. */
function persistedFailure(failure: ListFailure): { errorCode: ZvooveErrorCode; errorHttpStatus?: number } {
  return { errorCode: failure.errorCode, ...(failure.errorHttpStatus !== undefined ? { errorHttpStatus: failure.errorHttpStatus } : {}) };
}

async function listContacts(candidateResourceId: string): Promise<ListResult<ZvooveCandidateContact>> {
  const result = await zvooveGet(`/temp-staffing-de/v1/candidates/${encodeURIComponent(candidateResourceId)}/contacts`);
  if (!result.success) {
    return { ok: false, failure: failureOf(result.error) };
  }
  const parsed = candidateContactListSchema.safeParse(result.data);
  return parsed.success ? { ok: true, data: parsed.data } : { ok: false, failure: INVALID_LIST_BODY };
}

async function listContactFiles(candidateResourceId: string): Promise<ListResult<ZvooveCandidateContactFile>> {
  const result = await zvooveGet(`/temp-staffing-de/v2/candidates/${encodeURIComponent(candidateResourceId)}/contacts/files`);
  if (!result.success) {
    return { ok: false, failure: failureOf(result.error) };
  }
  const parsed = candidateContactFileListSchema.safeParse(result.data);
  return parsed.success ? { ok: true, data: parsed.data } : { ok: false, failure: INVALID_LIST_BODY };
}

/**
 * Candidate file identities for read-only presence checks (see
 * document-presence.ts). Null when the list could not be read.
 */
export async function listCandidateFileIdentities(
  candidateResourceId: string,
  onFailure?: ListFailureSink,
): Promise<RemoteFileIdentity[] | null> {
  const files = await listContactFiles(candidateResourceId);
  if (!files.ok) {
    onFailure?.(files.failure.fields);
    return null;
  }
  return files.data.map((file) => ({ contactId: file.contactId, contactDbId: file.contactDbId }));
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

/**
 * Which existing Kontakt PowerPeople files under for this type; null when there is none, in which case
 * exactly one is created. Only the contact TYPE decides whether a Kontakt exists: a Kontakt of the type
 * with any Thema (the tenant also holds manually created PE Kontakte with a descriptive one) is reused,
 * and a differing Thema never causes a second Kontakt to be created.
 *
 * With several Kontakte of the type the choice is deterministic, never list order: for PE the Kontakt
 * PowerPeople created itself (Thema exactly "PE") comes first, then the lowest Kontakt id (the oldest).
 * A Kontakt that already holds the identical receipt is not chosen here but found earlier: the receipt
 * step reads the candidate's files and adopts an identical copy without uploading (receipt-export.ts).
 * AE / IS / GB keep the first Kontakt of the type, as before.
 */
export function pickKontakt(contacts: readonly ZvooveCandidateContact[], kontaktType: AnyKontaktType): ZvooveCandidateContact | null {
  const ofType = contacts.filter((contact) => contact.contactTypeId === kontaktType);
  if (ofType.length === 0) return null;
  if (kontaktType !== RECEIPT_KONTAKT_TYPE) return ofType[0];
  const own = ofType.filter((contact) => contact.subject === kontaktType);
  const pool = own.length > 0 ? own : ofType;
  return pool.reduce((lowest, contact) => (contact.id < lowest.id ? contact : lowest));
}

type ResolveKontaktResult =
  | { outcome: "resolved"; kontaktId: number }
  | { outcome: "failed"; errorCode?: ZvooveErrorCode; errorHttpStatus?: number; failureStage: DocumentFailureStage }
  | { outcome: "reconciliation_required"; errorCode?: ZvooveErrorCode; errorHttpStatus?: number; failureStage: DocumentFailureStage };

/**
 * Resolves an existing Kontakt of the target type, or creates exactly one
 * if none exists via POST /temp-staffing-de/v2/candidates/{id}/contacts —
 * Ticket T11.1: the v1 batch endpoint this previously called
 * (POST /v1/candidates/{id}/contacts, body a JSON array) is documented
 * `deprecated: true` (removal date 2026-11-21) in favor of this v2
 * single-contact endpoint, confirmed against the live Zvoove OpenAPI spec.
 * Body is a single object, not array-wrapped; the response is a bare
 * created id (int), not an array of ids. Deliberately minimal —
 * contactTypeId/subject/completed/contactOperatorId only. contactOperatorId is
 * optional per the published spec, but the live API rejects a create
 * without it (HTTP 400 "Validation error" on ContactOperatorId, confirmed
 * in production); it comes from ZVOOVE_CONTACT_OPERATOR_ID and, when that
 * is missing/invalid, no create is sent at all (clean `failed` /
 * configuration_error). Every other v2 request field (description, dispatcher, direction, card, articleId, reminderDate,
 * reminderOperators) stays unsent — current product behavior needs none.
 *
 * An ambiguous create (transport timeout/network error/5xx/unexpected
 * status) — or a definitive 2xx response whose body could not be parsed
 * for a created id — is resolved the same way: a before/after diff
 * against a fresh Kontakt list, per
 * lib/zvoove/outbound/ambiguous-write.ts's own fail-closed rule. Never
 * creates a second Kontakt of the same type. The triggering
 * ZvooveErrorCode (or "invalid_response" for an unparseable 2xx body) is
 * carried through to a `reconciliation_required`/`failed` outcome so it
 * can be persisted for future diagnosis (Ticket T11.1) — never a raw
 * response body, header, or applicant-derived value. Ticket T11.2 adds
 * the triggering numeric HTTP status alongside the code wherever one is
 * actually available: zvoovePostJson's failure result carries it
 * (`error.status`), so both the definitive-failure and ambiguous-error
 * branches below thread it straight through. The "invalid_response"
 * branch (a *successful* HTTP response whose body didn't parse) has no
 * such status to thread — zvoovePostJson's own success return value
 * (`{success:true,data}`) never carries the 200/201/204 it validated
 * against, only its own failure branch does — so `errorHttpStatus` is
 * genuinely unavailable there, not merely omitted.
 */
async function resolveOrCreateKontakt(
  candidateResourceId: string,
  kontaktType: AnyKontaktType,
  correlation?: DocumentLogCorrelation,
): Promise<ResolveKontaktResult> {
  const beforeResult = await listContacts(candidateResourceId);
  if (!beforeResult.ok) {
    logDocumentReadFailure({ stage: "contact_lookup", route: kontaktType, failure: beforeResult.failure.fields, correlation });
    // Nothing was written: a clean failure, with the reason preserved.
    return { outcome: "failed", ...persistedFailure(beforeResult.failure), failureStage: "contact_lookup" };
  }
  const before = beforeResult.data;

  const existing = pickKontakt(before, kontaktType);
  if (existing) {
    return { outcome: "resolved", kontaktId: existing.id };
  }

  const contactOperatorId = getZvooveContactOperatorId();
  if (contactOperatorId === null) {
    // Fail closed before any write: nothing was sent, so this is a clean,
    // safely-retryable failure once the configuration is fixed.
    console.error("zvoove_contact_operator_id_not_configured", { route: kontaktType });
    return { outcome: "failed", errorCode: "configuration_error", failureStage: "contact_create" };
  }

  const createResult = await zvoovePostJson(`/temp-staffing-de/v2/candidates/${encodeURIComponent(candidateResourceId)}/contacts`, {
    contactTypeId: kontaktType,
    // Zvoove "Thema": the same abbreviation as the contact type (AE/IS/GB).
    subject: kontaktType,
    completed: true,
    contactOperatorId,
  });

  const reconcileCreate = async (triggerErrorCode: ZvooveErrorCode, triggerHttpStatus?: number): Promise<ResolveKontaktResult> => {
    let listFailure: ZvooveFailureFields | undefined;
    const reconciled = await reconcileAmbiguousWrite<ZvooveCandidateContact, number>({
      before,
      keyOf: (contact) => String(contact.id),
      listCurrent: async () => {
        const current = await listContacts(candidateResourceId);
        if (!current.ok) listFailure = current.failure.fields;
        return current.ok ? current.data : null;
      },
      verify: (contact) => Promise.resolve(contact.contactTypeId === kontaktType),
      identityOf: (contact) => contact.id,
      onSummary: (summary) =>
        logReconciliationSummary({
          stage: "contact_create",
          route: kontaktType,
          trigger: { errorCode: triggerErrorCode, httpStatus: triggerHttpStatus },
          summary,
          listFailure,
          correlation,
        }),
    });
    if (reconciled.outcome === "success") {
      return { outcome: "resolved", kontaktId: reconciled.identity };
    }
    return { outcome: "reconciliation_required", errorCode: triggerErrorCode, errorHttpStatus: triggerHttpStatus, failureStage: "contact_create" };
  };

  if (!createResult.success) {
    const ambiguous = isAmbiguousZvooveError(createResult.error);
    logDocumentWriteFailure({
      stage: "candidate_contact_create",
      route: kontaktType,
      failure: failureFields(createResult.error),
      ambiguous,
      correlation,
    });
    if (ambiguous) {
      return reconcileCreate(createResult.error.code, createResult.error.status);
    }
    return { outcome: "failed", errorCode: createResult.error.code, errorHttpStatus: createResult.error.status, failureStage: "contact_create" };
  }

  const parsedId = candidateContactCreateResponseSchema.safeParse(createResult.data);
  if (!parsedId.success) {
    // A definitive 2xx response whose body did not contain a usable
    // created id — determine the true state via the same diff mechanism
    // rather than guessing. Reuses the closed ZvooveErrorCode vocabulary
    // ("invalid_response" — a documented-success-status response that
    // failed our own shape validation) rather than inventing a new code.
    // No numeric status is available here — see this function's own
    // docstring.
    return reconcileCreate("invalid_response");
  }

  return { outcome: "resolved", kontaktId: parsedId.data };
}

export type CandidateDocumentExportResult =
  | { outcome: "success"; zvooveKontaktId: number; zvooveContactId: number; zvooveContactDbId: number }
  | { outcome: "failed"; errorCode?: ZvooveErrorCode; errorHttpStatus?: number; failureStage: DocumentFailureStage }
  | {
      outcome: "reconciliation_required";
      errorCode?: ZvooveErrorCode;
      errorHttpStatus?: number;
      failureStage: DocumentFailureStage;
      /**
       * Present when the upload answered with a file identity but its
       * content could not be confirmed (stage file_readback): the file
       * exists in Zvoove. Recording it lets the recovery verify exactly
       * that file instead of searching, and keeps the row from being
       * released as "absent".
       */
      zvooveKontaktId?: number;
      zvooveContactId?: number;
      zvooveContactDbId?: number;
    };

type CandidateExportParams = {
  candidateResourceId: string;
  kontaktType: AnyKontaktType;
  fileBuffer: Buffer;
  filename: string;
  mimeType: string;
  expectedSha256: string;
  /** Log correlation only (export attempt, document type, ordinal); never affects the export. */
  correlation?: DocumentLogCorrelation;
};

/**
 * One diagnostic line for every non-success outcome of a document write:
 * which stage, which route, what Zvoove answered, how large the file was and
 * which export attempt it belongs to. Never a candidate/applicant id,
 * Personalnummer, filename, MIME type, bytes, checksum or any response body.
 * The per-request detail (timing, Retry-After, trace id, ProblemDetails
 * summary) is logged where the failing call happens (diagnostic-log.ts).
 */
export async function exportDocumentToCandidate(params: CandidateExportParams): Promise<CandidateDocumentExportResult> {
  const result = await exportDocumentToCandidateUnlogged(params);
  if (result.outcome !== "success") {
    logDocumentExportOutcome({
      outcome: result.outcome,
      stage: result.failureStage,
      route: params.kontaktType,
      errorCode: result.errorCode,
      httpStatus: result.errorHttpStatus,
      fileSizeBytes: params.fileBuffer.length,
      correlation: params.correlation,
    });
  }
  return result;
}

async function exportDocumentToCandidateUnlogged(params: CandidateExportParams): Promise<CandidateDocumentExportResult> {
  // Backstop: nothing above the zvoove size limit is ever sent, whoever the caller is.
  if (exceedsExportLimit(params.fileBuffer.length)) {
    return { outcome: "failed", failureStage: "precheck" };
  }
  const kontakt = await resolveOrCreateKontakt(params.candidateResourceId, params.kontaktType, params.correlation);
  if (kontakt.outcome !== "resolved") {
    return kontakt;
  }

  const beforeFilesResult = await listContactFiles(params.candidateResourceId);
  if (!beforeFilesResult.ok) {
    logDocumentReadFailure({ stage: "file_listing", route: params.kontaktType, failure: beforeFilesResult.failure.fields, correlation: params.correlation });
    // Nothing was uploaded yet: a clean failure, with the reason preserved.
    return { outcome: "failed", ...persistedFailure(beforeFilesResult.failure), failureStage: "file_listing" };
  }
  const beforeFiles = beforeFilesResult.data;

  const uploadResult = await zvoovePostMultipart(
    `/temp-staffing-de/v2/candidates/${encodeURIComponent(params.candidateResourceId)}/contacts/files`,
    { ContactId: String(kontakt.kontaktId), FileType: "File" },
    { buffer: params.fileBuffer, filename: params.filename, mimeType: params.mimeType },
    "File",
  );

  const reconcileUpload = async (triggerErrorCode: ZvooveErrorCode, triggerHttpStatus?: number): Promise<CandidateDocumentExportResult> => {
    let listFailure: ZvooveFailureFields | undefined;
    let verifyFailure: ZvooveFailureFields | undefined;
    const reconciled = await reconcileAmbiguousWrite<ZvooveCandidateContactFile, { contactId: number; contactDbId: number }>({
      before: beforeFiles,
      keyOf: (file) => `${file.contactId}#${file.contactDbId}`,
      listCurrent: async () => {
        const current = await listContactFiles(params.candidateResourceId);
        if (!current.ok) listFailure = current.failure.fields;
        return current.ok ? current.data : null;
      },
      verify: async (file) => {
        const check = await downloadAndMatches(file.contactId, file.contactDbId, params.expectedSha256, params.fileBuffer.length);
        verifyFailure = check.failure;
        return check.matches;
      },
      identityOf: (file) => ({ contactId: file.contactId, contactDbId: file.contactDbId }),
      onSummary: (summary) =>
        logReconciliationSummary({
          stage: "file_upload",
          route: params.kontaktType,
          trigger: { errorCode: triggerErrorCode, httpStatus: triggerHttpStatus },
          summary,
          listFailure,
          verifyFailure,
          correlation: params.correlation,
        }),
    });
    if (reconciled.outcome === "success") {
      return {
        outcome: "success",
        zvooveKontaktId: kontakt.kontaktId,
        zvooveContactId: reconciled.identity.contactId,
        zvooveContactDbId: reconciled.identity.contactDbId,
      };
    }
    return { outcome: "reconciliation_required", errorCode: triggerErrorCode, errorHttpStatus: triggerHttpStatus, failureStage: "file_upload" };
  };

  if (!uploadResult.success) {
    const ambiguous = isAmbiguousZvooveError(uploadResult.error);
    logDocumentWriteFailure({
      stage: "candidate_contact_file_upload",
      route: params.kontaktType,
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

  const parsedUpload = uploadCandidateContactFileResponseSchema.safeParse(uploadResult.data);
  if (!parsedUpload.success) {
    // No numeric status available — same reasoning as the create path's
    // identical branch above.
    return reconcileUpload("invalid_response");
  }

  // A definitive success response with a parsed id pair still gets its
  // content byte-verified before being trusted — same "never silently
  // treated as success" discipline export-service.ts already applies to
  // the structured PUT (a fresh verification GET always follows, even
  // after a successful PUT).
  const readback = await downloadAndMatches(
    parsedUpload.data.contactId,
    parsedUpload.data.contactDbId,
    params.expectedSha256,
    params.fileBuffer.length,
  );
  if (readback.matches === true) {
    return {
      outcome: "success",
      zvooveKontaktId: kontakt.kontaktId,
      zvooveContactId: parsedUpload.data.contactId,
      zvooveContactDbId: parsedUpload.data.contactDbId,
    };
  }

  // A checksum mismatch (or a failed content-read inside downloadAndMatches)
  // after an otherwise-definitive upload response — not proof of failure,
  // reuses "invalid_response" for the same reason the unparseable-body
  // case above does: the response we got was not the one we could trust.
  // The upload DID answer with a file identity, so it is kept: the file
  // exists in Zvoove and a later recovery verifies exactly that file.
  logReadbackUnconfirmed({
    stage: "file_readback",
    route: params.kontaktType,
    reason: readback.matches === null ? "verify_unreadable" : "checksum_mismatch",
    failure: readback.failure,
    correlation: params.correlation,
  });
  return {
    outcome: "reconciliation_required",
    errorCode: "invalid_response",
    failureStage: "file_readback",
    zvooveKontaktId: kontakt.kontaktId,
    zvooveContactId: parsedUpload.data.contactId,
    zvooveContactDbId: parsedUpload.data.contactDbId,
  };
}
