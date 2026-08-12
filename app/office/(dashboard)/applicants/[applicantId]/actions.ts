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

const NOT_AUTHORIZED_ERROR_MESSAGE = "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.";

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
