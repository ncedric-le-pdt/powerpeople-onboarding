"use server";

import { verifyOfficeSession } from "@/lib/office/session";
import {
  getOfficeDocumentDownloadUrl,
  rejectOfficeDocument,
  verifyOfficeDocument,
  type OfficeDocumentDownloadResult,
  type OfficeDocumentMutationResult,
} from "@/lib/office/document-review-service";
import {
  transitionOfficeApplicantWorkflow,
  type OfficeWorkflowMutationResult,
  type OfficeWorkflowTargetStatus,
} from "@/lib/office/applicant-workflow-service";
import { getOfficeApplicantExportHistory, type OfficeExportHistoryEntry } from "@/lib/office/export-history-service";

const NOT_AUTHORIZED_ERROR_MESSAGE = "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.";
const EXPORT_HISTORY_ERROR_MESSAGE = "Der Exportverlauf konnte nicht geladen werden. Bitte versuchen Sie es erneut.";

// Every action here re-verifies the Office session itself — the
// protected (dashboard) layout gate is what stops an unauthenticated
// browser from ever rendering this page, but a Server Action is its own
// callable endpoint and must not trust that gate alone (Ticket 5.13.3
// §16). session.userId (never a browser-supplied value) is the only
// source for the office_user_id these mutations record.

export async function verifyDocumentAction(
  applicantId: string,
  documentId: string,
): Promise<OfficeDocumentMutationResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  return verifyOfficeDocument(applicantId, documentId, session.userId);
}

export async function rejectDocumentAction(
  applicantId: string,
  documentId: string,
  rejectionReason: string,
): Promise<OfficeDocumentMutationResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  return rejectOfficeDocument(applicantId, documentId, session.userId, rejectionReason);
}

export async function requestDocumentDownloadAction(
  applicantId: string,
  documentId: string,
): Promise<OfficeDocumentDownloadResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  return getOfficeDocumentDownloadUrl(applicantId, documentId);
}

export async function transitionWorkflowAction(
  applicantId: string,
  targetStatus: OfficeWorkflowTargetStatus,
  clarificationReason?: string,
): Promise<OfficeWorkflowMutationResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  return transitionOfficeApplicantWorkflow(applicantId, session.userId, targetStatus, clarificationReason);
}

export type OfficeExportHistoryActionResult =
  | { success: true; entries: OfficeExportHistoryEntry[] }
  | { success: false; error: string };

/**
 * Loaded on demand (Exportverlauf dialog opening), not alongside the
 * rest of the page's initial data — unlike getOfficeApplicantWorkflowHistory,
 * which the page loads eagerly since its own Verlauf section is always
 * visible. getOfficeApplicantExportHistory's own thrown Error (any RPC/
 * infrastructure failure) is caught here and converted into the same
 * fixed, generic result shape every other action in this file already
 * returns instead of letting it reject the Server Action call — the
 * dialog needs a clean error *state* to render, not an uncaught
 * rejection to handle itself.
 */
export async function getExportHistoryAction(applicantId: string): Promise<OfficeExportHistoryActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  try {
    const entries = await getOfficeApplicantExportHistory(applicantId);
    return { success: true, entries };
  } catch {
    return { success: false, error: EXPORT_HISTORY_ERROR_MESSAGE };
  }
}
