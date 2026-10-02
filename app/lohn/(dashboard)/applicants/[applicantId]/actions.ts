"use server";

import { verifyLohnSession } from "@/lib/lohn/session";
import {
  checkLohnDocument,
  completeLohnReview,
  getLohnDocumentDownloadUrl,
  rejectLohnDocument,
  retryLohnRejectionNotification,
  type LohnCheckDocumentResult,
  type LohnCompleteReviewResult,
  type LohnDocumentDownloadResult,
  type LohnRejectDocumentResult,
  type LohnRetryNotificationResult,
} from "@/lib/lohn/review-service";

const NOT_AUTHORIZED_ERROR_MESSAGE = "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.";

// Every action re-verifies the Lohn session itself — a Server Action is
// its own callable endpoint and must not rely on the layout gate. The
// user id handed to the database always comes from that verified session,
// never from the browser, and the database derives the branch from it.
// An Office session (no lohn_users row) fails verifyLohnSession() here.

export async function completeReviewAction(
  applicantId: string,
  seenDocumentIds: string[],
): Promise<LohnCompleteReviewResult> {
  const session = await verifyLohnSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  return completeLohnReview(session.userId, applicantId, seenDocumentIds);
}

export async function checkDocumentAction(
  applicantId: string,
  documentId: string,
): Promise<LohnCheckDocumentResult> {
  const session = await verifyLohnSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  return checkLohnDocument(session.userId, applicantId, documentId);
}

export async function rejectDocumentAction(
  applicantId: string,
  documentId: string,
  rejectionReason: string,
): Promise<LohnRejectDocumentResult> {
  const session = await verifyLohnSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  return rejectLohnDocument(session.userId, applicantId, documentId, rejectionReason);
}

export async function retryRejectionNotificationAction(
  applicantId: string,
  documentId: string,
): Promise<LohnRetryNotificationResult> {
  const session = await verifyLohnSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  return retryLohnRejectionNotification(session.userId, applicantId, documentId);
}

export async function requestDocumentDownloadAction(
  applicantId: string,
  documentId: string,
): Promise<LohnDocumentDownloadResult> {
  const session = await verifyLohnSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  return getLohnDocumentDownloadUrl(session.userId, applicantId, documentId);
}
