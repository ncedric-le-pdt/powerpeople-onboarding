"use server";

import { verifyOfficeSession } from "@/lib/office/session";
import {
  getOfficeDocumentDownloadUrl,
  rejectOfficeDocument,
  retryRejectionNotification,
  verifyOfficeDocument,
  type OfficeDocumentDownloadResult,
  type OfficeDocumentMutationResult,
  type OfficeRejectDocumentResult,
  type OfficeRetryRejectionNotificationResult,
} from "@/lib/office/document-review-service";
import {
  transitionOfficeApplicantWorkflow,
  type OfficeWorkflowMutationResult,
  type OfficeWorkflowTargetStatus,
} from "@/lib/office/applicant-workflow-service";
import { getOfficeApplicantExportHistory, type OfficeExportHistoryEntry } from "@/lib/office/export-history-service";
import {
  getOfficeApplicantZvooveExportHistory,
  type ZvooveExportAttemptEntry,
} from "@/lib/office/zvoove-export-history-service";
import {
  getOfficeApplicantDocumentReminders,
  previewOfficeMissingDocumentsRequest,
  sendOfficeDocumentReminderRequest,
  type OfficeDocumentReminderEntry,
} from "@/lib/office/document-reminder-service";
import {
  createOfficeInformationRequest,
  getOfficeInformationRequestSnapshot,
  resolveOfficeInformationRequest,
  retryOfficeInformationRequestDelivery,
  type OfficeCreateInformationRequestResult,
  type OfficeResolveInformationRequestResult,
  type OfficeRetryInformationRequestResult,
} from "@/lib/office/information-request-service";
import type { OfficeInformationRequestSnapshot, WithSnapshot } from "@/lib/office/information-request-snapshot";
import { completeDocumentRequirement, type CompleteDocumentRequirementResult } from "@/lib/office/document-completion-service";
import { markDocumentNotRequired, type MarkDocumentNotRequiredResult } from "@/lib/office/document-not-required-service";
import { canResolveDocumentRequirements } from "@/lib/office/branch-context";
import { getOfficeApplicantDetail } from "@/lib/office/applicant-detail-service";
import {
  authorizeHistoricalReceiptGeneration,
  retryOfficeReceiptGeneration,
  type OfficeHistoricalReceiptAuthorizationResult,
  type OfficeReceiptRetryResult,
} from "@/lib/office/submission-receipt-service";
import { listStaffChanges, loadStaffSection, saveStaffSection } from "@/lib/staff-edit/service";
import type {
  StaffHistoryActionResult,
  StaffLoadSectionActionResult,
  StaffSaveSectionActionResult,
} from "@/lib/staff-edit/action-types";
import type { StaffFormValues } from "@/lib/staff-edit/section-schemas";
import type { MissingDocument } from "@/lib/applicants/reminder-service";
import {
  requestZvooveDocumentExport,
  requestZvooveDocumentAbsenceAttestation,
  requestZvooveDocumentReconciliation,
  requestZvooveReceiptAbsenceAttestation,
  requestZvooveReceiptReconciliation,
  requestZvooveExport,
  type OfficeDocumentReconciliationResult,
  type OfficeZvooveDocumentExportResult,
  type OfficeZvooveExportResult,
} from "@/lib/office/zvoove-export-service";

const NOT_AUTHORIZED_ERROR_MESSAGE = "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.";
const ADMIN_ONLY_ERROR_MESSAGE = "Diese Aktion ist Administratoren vorbehalten.";
const EXPORT_HISTORY_ERROR_MESSAGE = "Der Exportverlauf konnte nicht geladen werden. Bitte versuchen Sie es erneut.";
const ZVOOVE_EXPORT_HISTORY_ERROR_MESSAGE =
  "Der zvoove-Übertragungsverlauf konnte nicht geladen werden. Bitte versuchen Sie es erneut.";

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

  return verifyOfficeDocument(applicantId, documentId, session.userId, session.branch);
}

export async function rejectDocumentAction(
  applicantId: string,
  documentId: string,
  rejectionReason: string,
): Promise<OfficeRejectDocumentResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  return rejectOfficeDocument(applicantId, documentId, session.userId, rejectionReason, session.branch);
}

export async function retryRejectionNotificationAction(
  applicantId: string,
  documentId: string,
): Promise<OfficeRetryRejectionNotificationResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  return retryRejectionNotification(applicantId, documentId, session.branch);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * "Nicht erforderlich": stops reminders for this one requirement; touches no document.
 * Administrators only; the database refuses everyone else as well.
 */
export async function markDocumentNotRequiredAction(
  applicantId: string,
  requirementId: string,
): Promise<MarkDocumentNotRequiredResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  if (!canResolveDocumentRequirements(session.role)) {
    return { success: false, error: ADMIN_ONLY_ERROR_MESSAGE };
  }
  if (!UUID_PATTERN.test(String(applicantId)) || !UUID_PATTERN.test(String(requirementId))) {
    return { success: false, error: "Dieses Dokument wurde nicht gefunden." };
  }

  return markDocumentNotRequired(applicantId, requirementId, session.userId, session.branch);
}

/**
 * "Erledigt": closes one outstanding Nachreichung by hand (document received
 * through another channel). Creates no document; stops reminders for this
 * requirement only. Administrators only; the database refuses everyone else.
 */
export async function completeDocumentRequirementAction(
  applicantId: string,
  requirementId: string,
): Promise<CompleteDocumentRequirementResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  if (!canResolveDocumentRequirements(session.role)) {
    return { success: false, error: ADMIN_ONLY_ERROR_MESSAGE };
  }
  if (!UUID_PATTERN.test(String(applicantId)) || !UUID_PATTERN.test(String(requirementId))) {
    return { success: false, error: "Dieses Dokument wurde nicht gefunden." };
  }

  return completeDocumentRequirement(applicantId, requirementId, session.userId, session.branch);
}

export async function requestDocumentDownloadAction(
  applicantId: string,
  documentId: string,
): Promise<OfficeDocumentDownloadResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  return getOfficeDocumentDownloadUrl(applicantId, documentId, session.branch);
}

/**
 * Recovery for the Einreichungsnachweis (pending / failed / interrupted generation). Branch and
 * session come from the verified Office session; the generation routine is idempotent and
 * lease-fenced, so this can neither create a second receipt nor regenerate a finalized one.
 */
export async function retryReceiptGenerationAction(applicantId: string): Promise<OfficeReceiptRetryResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  return retryOfficeReceiptGeneration(applicantId, session.branch);
}

/**
 * Records the decision to generate the Einreichungsnachweis of a HISTORICAL submission. Not wired to
 * any button yet: it exists so the decision is an explicit, audited, branch-checked act.
 */
export async function authorizeHistoricalReceiptAction(
  applicantId: string,
  reason: string,
): Promise<OfficeHistoricalReceiptAuthorizationResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  return authorizeHistoricalReceiptGeneration(applicantId, session.userId, reason, session.branch);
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

  return transitionOfficeApplicantWorkflow(applicantId, session.userId, targetStatus, session.branch, clarificationReason);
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
    const entries = await getOfficeApplicantExportHistory(applicantId, session.branch);
    return { success: true, entries };
  } catch {
    return { success: false, error: EXPORT_HISTORY_ERROR_MESSAGE };
  }
}

export type OfficeZvooveExportHistoryActionResult =
  | { success: true; entries: ZvooveExportAttemptEntry[] }
  | { success: false; error: string };

/** Loaded on demand alongside getExportHistoryAction, same posture (Exportverlauf dialog opening). */
export async function getZvooveExportHistoryAction(applicantId: string): Promise<OfficeZvooveExportHistoryActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  try {
    const entries = await getOfficeApplicantZvooveExportHistory(applicantId, session.branch);
    return { success: true, entries };
  } catch {
    return { success: false, error: ZVOOVE_EXPORT_HISTORY_ERROR_MESSAGE };
  }
}

const REMINDER_HISTORY_ERROR_MESSAGE =
  "Der Kommunikationsverlauf konnte nicht geladen werden. Bitte versuchen Sie es erneut.";
const APPLICANT_NOT_FOUND_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

export type OfficeDocumentReminderHistoryActionResult =
  | { success: true; entries: OfficeDocumentReminderEntry[] }
  | { success: false; error: string };

/** Loaded on demand (Kommunikationsverlauf dialog opening), same posture as getExportHistoryAction above. */
export async function getDocumentReminderHistoryAction(
  applicantId: string,
): Promise<OfficeDocumentReminderHistoryActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  try {
    const entries = await getOfficeApplicantDocumentReminders(applicantId, session.branch);
    return { success: true, entries };
  } catch {
    return { success: false, error: REMINDER_HISTORY_ERROR_MESSAGE };
  }
}

export type PreviewMissingDocumentsRequestActionResult =
  | { success: true; missingDocuments: MissingDocument[] }
  | { success: false; error: string };

/**
 * Read-only preview for the "Nachreichung anfordern" confirm dialog —
 * "Office sees what will be requested before sending" (the ticket's own
 * requirement). No side effects; sendMissingDocumentsRequestAction below
 * recomputes this independently at actual send time rather than trusting
 * whatever this call returned moments earlier.
 */
export async function previewMissingDocumentsRequestAction(
  applicantId: string,
): Promise<PreviewMissingDocumentsRequestActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  return previewOfficeMissingDocumentsRequest(applicantId, session.branch);
}

export type SendMissingDocumentsRequestActionResult =
  | { success: true; missingDocuments: MissingDocument[] }
  | { success: false; error: string };

/**
 * The actual "Nachreichung anfordern" send. Loads the applicant's
 * current email via getOfficeApplicantDetail (the same read every other
 * section on this page already uses) rather than trusting a
 * browser-supplied recipient address — the email that receives this
 * request is always the applicant's own current, server-verified
 * address.
 */
export async function sendMissingDocumentsRequestAction(
  applicantId: string,
): Promise<SendMissingDocumentsRequestActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  const detailResult = await getOfficeApplicantDetail(applicantId, session.branch);
  if (detailResult.status !== "found") {
    return { success: false, error: APPLICANT_NOT_FOUND_ERROR_MESSAGE };
  }

  return sendOfficeDocumentReminderRequest(
    applicantId,
    session.userId,
    detailResult.detail.email,
    session.branch,
  );
}

/**
 * The secure Office-only boundary around the T9.2 structured Zvoove
 * export service (Ticket T9.3). Accepts only `applicantId` — officeUserId
 * and officeBranch are never action parameters, always the verified
 * caller's own session.userId/session.branch, exactly like every other
 * action in this file. No visible button calls this yet (Ticket T9.4).
 *
 * verifyOfficeSession() is deliberately NOT wrapped in try/catch here,
 * matching every other action in this file: an infrastructure failure
 * (Auth service error, office_users query error) throws by that
 * function's own design, and is meant to propagate to the existing
 * Office error boundary (app/office/error.tsx) rather than be
 * misrepresented as an ordinary "not authorized" result.
 */
export async function exportApplicantToZvooveAction(applicantId: string): Promise<OfficeZvooveExportResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, code: "not_authorized", nextAction: "none" };
  }

  return requestZvooveExport(applicantId, session.userId, session.branch);
}

/**
 * Later, explicit transfer of newly verified documents for an already
 * exported applicant ("Neue Dokumente an zvoove übertragen"). Same
 * session-only identity rules as exportApplicantToZvooveAction: branch
 * and Office user come exclusively from the verified session, never from
 * the browser. The claim inside requestZvooveDocumentExport is what
 * enforces that the applicant belongs to this branch and is 'exported'.
 */
export async function exportApplicantDocumentsToZvooveAction(applicantId: string): Promise<OfficeZvooveDocumentExportResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, code: "not_authorized", nextAction: "none" };
  }

  return requestZvooveDocumentExport(applicantId, session.userId, session.branch);
}

/**
 * "Mit zvoove abgleichen" — settles one document whose Zvoove transfer is
 * uncertain, from evidence read out of Zvoove (never an upload). Identity
 * and branch come exclusively from the verified session; the note (why
 * Office reconciles) is mandatory and audited. The claim, the branch and
 * the uncertain row are enforced again inside the database.
 */
export async function reconcileDocumentExportAction(
  applicantId: string,
  documentId: string,
  note: string,
): Promise<OfficeDocumentReconciliationResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, code: "not_authorized" };
  }

  return requestZvooveDocumentReconciliation(applicantId, documentId, note, session.userId, session.branch);
}

/**
 * Attestation: Office states that the file is missing in Zvoove, so the
 * uncertain document may be sent again. The explicit confirmation and the
 * reason are mandatory; identity and branch come only from the session.
 */
export async function attestDocumentMissingInZvooveAction(
  applicantId: string,
  documentId: string,
  note: string,
  confirmedMissing: boolean,
): Promise<OfficeDocumentReconciliationResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, code: "not_authorized" };
  }

  return requestZvooveDocumentAbsenceAttestation(applicantId, documentId, note, confirmedMissing, session.userId, session.branch);
}

// -----------------------------------------------------------------------
// Bearbeiten + Änderungsverlauf (Office). The actor is the verified session
// user; the database re-verifies it against office_users, derives the
// branch and decides editability (submitted, not yet exported to Zvoove,
// no export running).
// -----------------------------------------------------------------------
const STAFF_HISTORY_ERROR_MESSAGE =
  "Der Änderungsverlauf konnte nicht geladen werden. Bitte versuchen Sie es erneut.";

export async function loadStaffSectionAction(
  applicantId: string,
  section: string,
): Promise<StaffLoadSectionActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { status: "error", message: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  return loadStaffSection({ userId: session.userId, role: "office", branch: session.branch }, applicantId, section);
}

export async function saveStaffSectionAction(
  applicantId: string,
  section: string,
  values: StaffFormValues,
  version: string,
): Promise<StaffSaveSectionActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, kind: "error", message: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  return saveStaffSection(
    { userId: session.userId, role: "office", branch: session.branch },
    applicantId,
    section,
    values,
    version,
  );
}

export async function getStaffChangeHistoryAction(applicantId: string): Promise<StaffHistoryActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  try {
    const actor = { userId: session.userId, role: "office" as const, branch: session.branch };
    return { success: true, events: await listStaffChanges(actor, applicantId) };
  } catch {
    return { success: false, error: STAFF_HISTORY_ERROR_MESSAGE };
  }
}

/** "Mit zvoove abgleichen" for an uncertain Einreichungsnachweis transfer (search only). */
export async function reconcileReceiptExportAction(
  applicantId: string,
  note: string,
): Promise<OfficeDocumentReconciliationResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, code: "not_authorized" };
  }

  return requestZvooveReceiptReconciliation(applicantId, note, session.userId, session.branch);
}

/** "Datei fehlt in zvoove" for the Einreichungsnachweis: an explicit, recorded Office attestation. */
export async function attestReceiptMissingInZvooveAction(
  applicantId: string,
  note: string,
  confirmedMissing: boolean,
): Promise<OfficeDocumentReconciliationResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, code: "not_authorized" };
  }

  return requestZvooveReceiptAbsenceAttestation(applicantId, note, confirmedMissing, session.userId, session.branch);
}

const REQUEST_KEY_MAX_LENGTH = 200;

/**
 * The history as it is right after a successful mutation, returned with the
 * action result so the page can show it without waiting for a router refresh
 * (which was observed to intermittently not apply after a Server Action).
 * A failed re-read is not an error of the mutation: null, and the refresh
 * remains the fallback.
 */
async function snapshotAfterMutation(applicantId: string, branch: Parameters<typeof getOfficeInformationRequestSnapshot>[1]): Promise<OfficeInformationRequestSnapshot | null> {
  try {
    return await getOfficeInformationRequestSnapshot(applicantId, branch);
  } catch {
    return null;
  }
}

/**
 * "Informationen anfordern": creates the request and emails the response link.
 * requestKey (one per opened dialog) makes a repeated submit a no-op.
 */
export async function createInformationRequestAction(
  applicantId: string,
  message: string,
  requestKey: string,
): Promise<WithSnapshot<OfficeCreateInformationRequestResult>> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  if (
    !UUID_PATTERN.test(String(applicantId)) ||
    typeof message !== "string" ||
    typeof requestKey !== "string" ||
    requestKey.trim() === "" ||
    requestKey.length > REQUEST_KEY_MAX_LENGTH
  ) {
    return { success: false, error: "Diese Bewerber:in wurde nicht gefunden." };
  }

  const result = await createOfficeInformationRequest({
    applicantId,
    message,
    requestKey,
    officeUserId: session.userId,
    officeBranch: session.branch,
  });
  if (!result.success) return result as WithSnapshot<OfficeCreateInformationRequestResult>;
  return { ...result, snapshot: await snapshotAfterMutation(applicantId, session.branch) };
}

export async function retryInformationRequestDeliveryAction(
  applicantId: string,
  requestId: string,
): Promise<WithSnapshot<OfficeRetryInformationRequestResult>> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  if (!UUID_PATTERN.test(String(applicantId)) || !UUID_PATTERN.test(String(requestId))) {
    return { success: false, error: "Diese Informationsanfrage wurde nicht gefunden." };
  }

  const result = await retryOfficeInformationRequestDelivery({
    applicantId,
    requestId,
    officeUserId: session.userId,
    officeBranch: session.branch,
  });
  if (!result.success) return result as WithSnapshot<OfficeRetryInformationRequestResult>;
  return { ...result, snapshot: await snapshotAfterMutation(applicantId, session.branch) };
}

export async function resolveInformationRequestAction(
  applicantId: string,
  requestId: string,
): Promise<WithSnapshot<OfficeResolveInformationRequestResult>> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  if (!UUID_PATTERN.test(String(applicantId)) || !UUID_PATTERN.test(String(requestId))) {
    return { success: false, error: "Diese Informationsanfrage wurde nicht gefunden." };
  }

  const result = await resolveOfficeInformationRequest({
    applicantId,
    requestId,
    officeUserId: session.userId,
    officeBranch: session.branch,
  });
  if (!result.success) return result as WithSnapshot<OfficeResolveInformationRequestResult>;
  return { ...result, snapshot: await snapshotAfterMutation(applicantId, session.branch) };
}
