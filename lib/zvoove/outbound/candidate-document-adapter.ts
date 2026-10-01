import "server-only";
import { getZvooveContactOperatorId } from "../config";
import { zvooveGet, zvooveGetBinary, zvoovePostJson, zvoovePostMultipart } from "../http-client";
import { isAmbiguousZvooveError, type ZvooveError, type ZvooveErrorCode } from "../errors";
import { reconcileAmbiguousWrite } from "./ambiguous-write";
import { sha256Hex } from "./document-bytes";
import type { CandidateKontaktType } from "./document-routing";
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

async function listContacts(candidateResourceId: string): Promise<ZvooveCandidateContact[] | null> {
  const result = await zvooveGet(`/temp-staffing-de/v1/candidates/${encodeURIComponent(candidateResourceId)}/contacts`);
  if (!result.success) {
    return null;
  }
  const parsed = candidateContactListSchema.safeParse(result.data);
  return parsed.success ? parsed.data : null;
}

async function listContactFiles(candidateResourceId: string): Promise<ZvooveCandidateContactFile[] | null> {
  const result = await zvooveGet(`/temp-staffing-de/v2/candidates/${encodeURIComponent(candidateResourceId)}/contacts/files`);
  if (!result.success) {
    return null;
  }
  const parsed = candidateContactFileListSchema.safeParse(result.data);
  return parsed.success ? parsed.data : null;
}

type CandidateDocumentWriteStage = "candidate_contact_create" | "candidate_contact_file_upload";

/**
 * Diagnostic-only: one structured line whenever Zvoove rejects a
 * candidate Kontakt create / file upload with HTTP 400 specifically (the
 * documented ProblemDetails response under investigation) — every other
 * status, and every transport-level failure, stays exactly as silent as
 * before. Distinguishes the two write stages, which are otherwise
 * indistinguishable in the persisted applicant_zvoove_document_exports
 * row. Changes no outcome.
 *
 * Exactly these fields, never more: no candidate/applicant id,
 * Personalnummer, filename, MIME type, bytes, checksum, headers, request
 * body, or raw response body. `problem` is http-client.ts's already
 * sanitized, whitelisted ProblemDetails summary (HTTP 400 only).
 */
function logRejectedWrite(stage: CandidateDocumentWriteStage, route: CandidateKontaktType, error: ZvooveError): void {
  if (error.status !== 400) {
    return;
  }
  console.error("zvoove_document_write_rejected", {
    stage,
    route,
    httpStatus: error.status,
    errorCode: error.code,
    ...(error.problem ? { problem: error.problem } : {}),
  });
}

async function downloadAndMatches(contactId: number, contactDbId: number, expectedSha256: string): Promise<boolean | null> {
  const result = await zvooveGetBinary(`/temp-staffing-de/v1/documents/${contactId}/${contactDbId}/content`);
  if (!result.success) {
    return null;
  }
  return sha256Hex(result.data) === expectedSha256;
}

type ResolveKontaktResult =
  | { outcome: "resolved"; kontaktId: number }
  | { outcome: "failed"; errorCode?: ZvooveErrorCode; errorHttpStatus?: number }
  | { outcome: "reconciliation_required"; errorCode?: ZvooveErrorCode; errorHttpStatus?: number };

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
async function resolveOrCreateKontakt(candidateResourceId: string, kontaktType: CandidateKontaktType): Promise<ResolveKontaktResult> {
  const before = await listContacts(candidateResourceId);
  if (before === null) {
    return { outcome: "failed" };
  }

  const existing = before.find((contact) => contact.contactTypeId === kontaktType);
  if (existing) {
    return { outcome: "resolved", kontaktId: existing.id };
  }

  const contactOperatorId = getZvooveContactOperatorId();
  if (contactOperatorId === null) {
    // Fail closed before any write: nothing was sent, so this is a clean,
    // safely-retryable failure once the configuration is fixed.
    console.error("zvoove_contact_operator_id_not_configured", { route: kontaktType });
    return { outcome: "failed", errorCode: "configuration_error" };
  }

  const createResult = await zvoovePostJson(`/temp-staffing-de/v2/candidates/${encodeURIComponent(candidateResourceId)}/contacts`, {
    contactTypeId: kontaktType,
    // Zvoove "Thema": the same abbreviation as the contact type (AE/IS/GB).
    subject: kontaktType,
    completed: true,
    contactOperatorId,
  });

  const reconcileCreate = async (triggerErrorCode: ZvooveErrorCode, triggerHttpStatus?: number): Promise<ResolveKontaktResult> => {
    const reconciled = await reconcileAmbiguousWrite<ZvooveCandidateContact, number>({
      before,
      keyOf: (contact) => String(contact.id),
      listCurrent: () => listContacts(candidateResourceId),
      verify: (contact) => Promise.resolve(contact.contactTypeId === kontaktType),
      identityOf: (contact) => contact.id,
    });
    if (reconciled.outcome === "success") {
      return { outcome: "resolved", kontaktId: reconciled.identity };
    }
    return { outcome: "reconciliation_required", errorCode: triggerErrorCode, errorHttpStatus: triggerHttpStatus };
  };

  if (!createResult.success) {
    logRejectedWrite("candidate_contact_create", kontaktType, createResult.error);
    if (isAmbiguousZvooveError(createResult.error)) {
      return reconcileCreate(createResult.error.code, createResult.error.status);
    }
    return { outcome: "failed", errorCode: createResult.error.code, errorHttpStatus: createResult.error.status };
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
  | { outcome: "failed"; errorCode?: ZvooveErrorCode; errorHttpStatus?: number }
  | { outcome: "reconciliation_required"; errorCode?: ZvooveErrorCode; errorHttpStatus?: number };

export async function exportDocumentToCandidate(params: {
  candidateResourceId: string;
  kontaktType: CandidateKontaktType;
  fileBuffer: Buffer;
  filename: string;
  mimeType: string;
  expectedSha256: string;
}): Promise<CandidateDocumentExportResult> {
  const kontakt = await resolveOrCreateKontakt(params.candidateResourceId, params.kontaktType);
  if (kontakt.outcome !== "resolved") {
    return kontakt;
  }

  const beforeFiles = await listContactFiles(params.candidateResourceId);
  if (beforeFiles === null) {
    return { outcome: "failed" };
  }

  const uploadResult = await zvoovePostMultipart(
    `/temp-staffing-de/v2/candidates/${encodeURIComponent(params.candidateResourceId)}/contacts/files`,
    { ContactId: String(kontakt.kontaktId), FileType: "File" },
    { buffer: params.fileBuffer, filename: params.filename, mimeType: params.mimeType },
    "File",
  );

  const reconcileUpload = async (triggerErrorCode: ZvooveErrorCode, triggerHttpStatus?: number): Promise<CandidateDocumentExportResult> => {
    const reconciled = await reconcileAmbiguousWrite<ZvooveCandidateContactFile, { contactId: number; contactDbId: number }>({
      before: beforeFiles,
      keyOf: (file) => `${file.contactId}#${file.contactDbId}`,
      listCurrent: () => listContactFiles(params.candidateResourceId),
      verify: (file) => downloadAndMatches(file.contactId, file.contactDbId, params.expectedSha256),
      identityOf: (file) => ({ contactId: file.contactId, contactDbId: file.contactDbId }),
    });
    if (reconciled.outcome === "success") {
      return {
        outcome: "success",
        zvooveKontaktId: kontakt.kontaktId,
        zvooveContactId: reconciled.identity.contactId,
        zvooveContactDbId: reconciled.identity.contactDbId,
      };
    }
    return { outcome: "reconciliation_required", errorCode: triggerErrorCode, errorHttpStatus: triggerHttpStatus };
  };

  if (!uploadResult.success) {
    logRejectedWrite("candidate_contact_file_upload", params.kontaktType, uploadResult.error);
    if (isAmbiguousZvooveError(uploadResult.error)) {
      return reconcileUpload(uploadResult.error.code, uploadResult.error.status);
    }
    return { outcome: "failed", errorCode: uploadResult.error.code, errorHttpStatus: uploadResult.error.status };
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
  const matches = await downloadAndMatches(parsedUpload.data.contactId, parsedUpload.data.contactDbId, params.expectedSha256);
  if (matches === true) {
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
  return { outcome: "reconciliation_required", errorCode: "invalid_response" };
}
