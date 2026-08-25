import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { formatDocumentTypeLabel } from "@/lib/office/applicant-detail-labels";
import {
  previewMissingDocumentsForRequest,
  sendOfficeMissingDocumentsRequest,
  type MissingDocument,
} from "@/lib/applicants/reminder-service";

const GENERIC_ERROR_MESSAGE = "Failed to load office applicant document reminders";

export type OfficeDocumentReminderType = "automatic_reminder" | "office_missing_documents_request";

export type OfficeDocumentReminderEntry = {
  reminderId: string;
  reminderType: OfficeDocumentReminderType;
  /** null for a genuinely automatic reminder, or for a manual one whose office account no longer resolves to a name — the caller distinguishes those two cases via reminderType, not this field. */
  sentByName: string | null;
  recipientEmail: string;
  missingDocumentLabels: string[];
  sentAt: string;
};

type OfficeGetApplicantDocumentRemindersRpcRow = {
  reminder_id: string;
  reminder_type: OfficeDocumentReminderType;
  sent_by_name: string | null;
  recipient_email: string;
  missing_document_types: string[];
  sent_at: string;
};

/**
 * "Kommunikationsverlauf" read, newest first, via
 * office_get_applicant_document_reminders (SECURITY DEFINER,
 * service_role-only) — mirrors getOfficeApplicantExportHistory's exact
 * posture: any RPC error throws a generic Error for the existing
 * app/office/error.tsx boundary, never a silently empty array.
 * missing_document_types (raw document_type strings, stored for
 * eventual re-derivation/audit) is resolved to display labels here via
 * formatDocumentTypeLabel — the exact same lookup every other part of
 * the Office UI already uses for this, so a reminder sent for a
 * document type whose label later changes still displays consistently
 * with everything else on the page.
 */
export async function getOfficeApplicantDocumentReminders(
  applicantId: string,
): Promise<OfficeDocumentReminderEntry[]> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_applicant_document_reminders", {
    p_applicant_id: applicantId,
  });

  if (error) {
    console.error(GENERIC_ERROR_MESSAGE, { code: error.code ?? "UNKNOWN" });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  const rows = (data ?? []) as OfficeGetApplicantDocumentRemindersRpcRow[];
  return rows.map((row) => ({
    reminderId: row.reminder_id,
    reminderType: row.reminder_type,
    sentByName: row.sent_by_name,
    recipientEmail: row.recipient_email,
    missingDocumentLabels: row.missing_document_types.map(formatDocumentTypeLabel),
    sentAt: row.sent_at,
  }));
}

export type OfficePreviewMissingDocumentsResult =
  | { success: true; missingDocuments: MissingDocument[] }
  | { success: false; error: string };

/** Thin re-export boundary — lib/applicants/reminder-service.ts already does the real work; this file exists so every Office-facing read/write goes through lib/office/*, matching this codebase's own module-boundary convention. */
export async function previewOfficeMissingDocumentsRequest(
  applicantId: string,
): Promise<OfficePreviewMissingDocumentsResult> {
  return previewMissingDocumentsForRequest(applicantId);
}

export type OfficeSendMissingDocumentsRequestResult =
  | { success: true; missingDocuments: MissingDocument[] }
  | { success: false; error: string };

export async function sendOfficeDocumentReminderRequest(
  applicantId: string,
  officeUserId: string,
  recipientEmail: string,
): Promise<OfficeSendMissingDocumentsRequestResult> {
  return sendOfficeMissingDocumentsRequest(applicantId, officeUserId, recipientEmail);
}
