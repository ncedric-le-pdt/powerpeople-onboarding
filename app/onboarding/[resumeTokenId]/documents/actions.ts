"use server";

import { cookies } from "next/headers";
import { z } from "zod";
import { ALLOWED_DOCUMENT_MIME_TYPES, MAX_DOCUMENT_FILE_SIZE_BYTES } from "@/lib/onboarding/document-limits";
import { verifyApplicantSession } from "@/lib/applicants/session-verification";
import {
  createDocumentUploadAuthorization,
  confirmStoredDocumentUpload,
  confirmStoredDocumentReplacement,
  abandonPendingDocumentUpload,
  supersedeDocument,
  setDocumentSide,
  createDocumentDownloadUrl,
  completeDocumentsStep,
  completeNachreichung,
  type CreateDocumentUploadAuthorizationResult,
  type CreateDocumentDownloadUrlResult,
  type SimpleDocumentMutationResult,
} from "@/lib/applicants/document-service";

const RESUME_TOKEN_COOKIE_NAME = "pp_onboarding_v1";
const resumeTokenIdSchema = z.uuid();

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

const ALLOWED_MIME_TYPES = ALLOWED_DOCUMENT_MIME_TYPES;
const MAX_FILE_SIZE_BYTES = MAX_DOCUMENT_FILE_SIZE_BYTES;
const MAX_FILENAME_LENGTH = 255;

const prepareUploadInputSchema = z.object({
  requirementId: z.uuid(),
  originalFilename: z.string().trim().min(1).max(MAX_FILENAME_LENGTH),
  mimeType: z.enum(ALLOWED_MIME_TYPES),
  fileSize: z.number().int().positive().max(MAX_FILE_SIZE_BYTES),
  replacedDocumentId: z.uuid().nullish(),
  side: z.enum(["front", "back"]).nullish(),
});

const documentIdInputSchema = z.object({
  documentId: z.uuid(),
});

const setSideInputSchema = z.object({
  documentId: z.uuid(),
  side: z.enum(["front", "back"]),
});

const replacementConfirmInputSchema = z.object({
  newDocumentId: z.uuid(),
  replacedDocumentId: z.uuid(),
});

export type PrepareDocumentUploadActionInput = z.infer<typeof prepareUploadInputSchema>;

/**
 * Resolves the verified applicantId for a Server Action call. Never
 * trusts an applicantId supplied by the browser (no action accepts one)
 * — identity is re-derived from resumeTokenId + the HttpOnly cookie + a
 * fresh session verification on every call, exactly like every page load
 * does. Returns null for any failure (missing/invalid cookie, invalid or
 * mismatched resumeTokenId) without distinguishing the reason.
 */
async function resolveApplicantId(resumeTokenId: string): Promise<string | null> {
  const cookieStore = await cookies();
  const rawToken = cookieStore.get(RESUME_TOKEN_COOKIE_NAME)?.value;

  if (!rawToken) {
    return null;
  }

  const session = await verifyApplicantSession(resumeTokenId, rawToken);

  if (!session.valid) {
    return null;
  }

  return session.applicantId;
}

/**
 * Requests a document-upload authorization: prepares the document row
 * and mints a short-lived Storage upload token for its server-generated
 * path. The browser never receives the service-role key or arbitrary
 * bucket access — only documentId, path, and token.
 *
 * The next UI ticket uploads with:
 *   supabase.storage
 *     .from("applicant-documents")
 *     .uploadToSignedUrl(path, token, file, {
 *       contentType: file.type,
 *       upsert: false,
 *     });
 */
export async function prepareDocumentUploadAction(
  resumeTokenId: string,
  input: PrepareDocumentUploadActionInput,
): Promise<CreateDocumentUploadAuthorizationResult> {
  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const parsedInput = prepareUploadInputSchema.safeParse(input);
  if (!parsedInput.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const applicantId = await resolveApplicantId(parsedResumeTokenId.data);
  if (!applicantId) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return createDocumentUploadAuthorization(applicantId, parsedInput.data);
}

/** Confirms a document upload only after Storage-object verification (see confirmStoredDocumentUpload). */
export async function confirmDocumentUploadAction(
  resumeTokenId: string,
  input: { documentId: string },
): Promise<SimpleDocumentMutationResult> {
  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const parsedInput = documentIdInputSchema.safeParse(input);
  if (!parsedInput.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const applicantId = await resolveApplicantId(parsedResumeTokenId.data);
  if (!applicantId) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return confirmStoredDocumentUpload(applicantId, parsedInput.data.documentId);
}

/** Confirms a document replacement only after Storage-object verification (see confirmStoredDocumentReplacement). */
export async function confirmDocumentReplacementAction(
  resumeTokenId: string,
  input: { newDocumentId: string; replacedDocumentId: string },
): Promise<SimpleDocumentMutationResult> {
  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const parsedInput = replacementConfirmInputSchema.safeParse(input);
  if (!parsedInput.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const applicantId = await resolveApplicantId(parsedResumeTokenId.data);
  if (!applicantId) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return confirmStoredDocumentReplacement(
    applicantId,
    parsedInput.data.newDocumentId,
    parsedInput.data.replacedDocumentId,
  );
}

/** Releases the slot of an upload that just failed in the browser; a no-op unless the document is still pending_upload (see abandonPendingDocumentUpload). */
export async function abandonPendingDocumentUploadAction(
  resumeTokenId: string,
  input: { documentId: string },
): Promise<SimpleDocumentMutationResult> {
  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const parsedInput = documentIdInputSchema.safeParse(input);
  if (!parsedInput.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const applicantId = await resolveApplicantId(parsedResumeTokenId.data);
  if (!applicantId) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return abandonPendingDocumentUpload(applicantId, parsedInput.data.documentId);
}

/** Marks a document as superseded via the underlying supersede_document RPC. */
export async function supersedeDocumentAction(
  resumeTokenId: string,
  input: { documentId: string },
): Promise<SimpleDocumentMutationResult> {
  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const parsedInput = documentIdInputSchema.safeParse(input);
  if (!parsedInput.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const applicantId = await resolveApplicantId(parsedResumeTokenId.data);
  if (!applicantId) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return supersedeDocument(applicantId, parsedInput.data.documentId);
}

/** Labels one of the applicant's own unlabeled permit files as Vorderseite/Rückseite (see setDocumentSide). */
export async function setDocumentSideAction(
  resumeTokenId: string,
  input: { documentId: string; side: "front" | "back" },
): Promise<SimpleDocumentMutationResult> {
  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const parsedInput = setSideInputSchema.safeParse(input);
  if (!parsedInput.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const applicantId = await resolveApplicantId(parsedResumeTokenId.data);
  if (!applicantId) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return setDocumentSide(applicantId, parsedInput.data.documentId, parsedInput.data.side);
}

/** Creates a short-lived signed download URL for the applicant's own document (see createDocumentDownloadUrl). */
export async function createDocumentDownloadUrlAction(
  resumeTokenId: string,
  input: { documentId: string },
): Promise<CreateDocumentDownloadUrlResult> {
  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const parsedInput = documentIdInputSchema.safeParse(input);
  if (!parsedInput.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const applicantId = await resolveApplicantId(parsedResumeTokenId.data);
  if (!applicantId) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return createDocumentDownloadUrl(applicantId, parsedInput.data.documentId);
}

/**
 * Completes the Documents step. Intentionally non-blocking (Ticket
 * 5.8.2 correction) — missing required documents never prevent success
 * or current_step advancement.
 */
export async function completeDocumentsStepAction(
  resumeTokenId: string,
): Promise<SimpleDocumentMutationResult> {
  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const applicantId = await resolveApplicantId(parsedResumeTokenId.data);
  if (!applicantId) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return completeDocumentsStep(applicantId);
}

/**
 * The applicant's explicit "Fertig" for a Nachreichung visit. Takes only
 * resumeTokenId — identity comes from the verified session, never from
 * the browser. Idempotent; changes no document, request or workflow state.
 */
export async function completeNachreichungAction(
  resumeTokenId: string,
): Promise<SimpleDocumentMutationResult> {
  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const applicantId = await resolveApplicantId(parsedResumeTokenId.data);
  if (!applicantId) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return completeNachreichung(applicantId);
}
