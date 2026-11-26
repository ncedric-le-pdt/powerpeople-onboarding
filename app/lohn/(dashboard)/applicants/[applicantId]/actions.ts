"use server";

import { after } from "next/server";
import { verifyLohnSession } from "@/lib/lohn/session";
import { deliverLohnRejectionNotification } from "@/lib/lohn/rejection-branch-notification-service";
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

import { listStaffChanges, loadStaffSection, saveStaffSection } from "@/lib/staff-edit/service";
import type {
  StaffHistoryActionResult,
  StaffLoadSectionActionResult,
  StaffSaveSectionActionResult,
} from "@/lib/staff-edit/action-types";
import type { StaffFormValues } from "@/lib/staff-edit/section-schemas";

const NOT_AUTHORIZED_ERROR_MESSAGE ="Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.";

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
  const result = await rejectLohnDocument(session.userId, applicantId, documentId, rejectionReason);
  if (result.success) {
    // Niederlassung notification: runs after the response, for a committed
    // rejection only. The database already holds the row to send.
    after(() => deliverLohnRejectionNotification(documentId));
  }
  return result;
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

// -----------------------------------------------------------------------
// Bearbeiten + Änderungsverlauf (Lohn). Same rules as every action here:
// the Lohn user id comes from the verified session; the database checks it
// against lohn_users and only lets Lohn edit applicants already exported to
// Zvoove (the existing Lohn population). Editing never exports anything.
// -----------------------------------------------------------------------
const STAFF_HISTORY_ERROR_MESSAGE =
  "Der Änderungsverlauf konnte nicht geladen werden. Bitte versuchen Sie es erneut.";

export async function loadStaffSectionAction(
  applicantId: string,
  section: string,
): Promise<StaffLoadSectionActionResult> {
  const session = await verifyLohnSession();
  if (!session.valid) {
    return { status: "error", message: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  return loadStaffSection({ userId: session.userId, role: "lohn" }, applicantId, section);
}

export async function saveStaffSectionAction(
  applicantId: string,
  section: string,
  values: StaffFormValues,
  version: string,
): Promise<StaffSaveSectionActionResult> {
  const session = await verifyLohnSession();
  if (!session.valid) {
    return { success: false, kind: "error", message: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  return saveStaffSection({ userId: session.userId, role: "lohn" }, applicantId, section, values, version);
}

export async function getStaffChangeHistoryAction(applicantId: string): Promise<StaffHistoryActionResult> {
  const session = await verifyLohnSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  try {
    return { success: true, events: await listStaffChanges({ userId: session.userId, role: "lohn" }, applicantId) };
  } catch {
    return { success: false, error: STAFF_HISTORY_ERROR_MESSAGE };
  }
}
