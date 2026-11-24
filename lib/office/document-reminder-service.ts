import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { formatDocumentTypeLabel } from "@/lib/office/applicant-detail-labels";
import { isActiveDocumentType } from "@/lib/onboarding/document-requirements";
import {
  previewMissingDocumentsForRequest,
  sendOfficeMissingDocumentsRequest,
  type MissingDocument,
} from "@/lib/applicants/reminder-service";
import type { Branch } from "@/lib/data/branches";

const GENERIC_ERROR_MESSAGE = "Failed to load office applicant document reminders";

export type OfficeDocumentReminderType = "automatic_reminder" | "office_missing_documents_request" | "invitation_reminder";

/** 'claimed' is a transient in-flight state (an automatic attempt reserved but not yet finalized) — expected to be rare/short-lived to actually observe, but a real, honest possibility to display rather than hide. */
export type OfficeDocumentReminderStatus = "claimed" | "sent" | "failed";

export type OfficeDocumentReminderEntry = {
  reminderId: string;
  reminderType: OfficeDocumentReminderType;
  status: OfficeDocumentReminderStatus;
  /** null for a genuinely automatic reminder, or for a manual one whose office account no longer resolves to a name — the caller distinguishes those two cases via reminderType, not this field. */
  sentByName: string | null;
  recipientEmail: string;
  missingDocumentLabels: string[];
  /** When this reminder attempt/record was created — always present, the correct field to order/display a timeline by, including for a 'failed' attempt that was never actually sent. */
  createdAt: string;
  /** Only set once a send is confirmed (status = 'sent') — null for 'claimed' and 'failed'. */
  sentAt: string | null;
};

type OfficeGetApplicantDocumentRemindersRpcRow = {
  reminder_id: string;
  reminder_type: OfficeDocumentReminderType;
  status: OfficeDocumentReminderStatus;
  sent_by_name: string | null;
  recipient_email: string;
  missing_document_types: string[];
  created_at: string;
  sent_at: string | null;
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
 * with everything else on the page. Retired document types (Ticket P1:
 * identity_document) are left out of the displayed labels — the stored
 * reminder row itself is never changed.
 */
export async function getOfficeApplicantDocumentReminders(
  applicantId: string,
  officeBranch: Branch,
): Promise<OfficeDocumentReminderEntry[]> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_applicant_document_reminders", {
    p_applicant_id: applicantId,
    p_office_branch: officeBranch,
  });

  if (error) {
    console.error(GENERIC_ERROR_MESSAGE, { code: error.code ?? "UNKNOWN" });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  const rows = (data ?? []) as OfficeGetApplicantDocumentRemindersRpcRow[];
  return rows.map((row) => ({
    reminderId: row.reminder_id,
    reminderType: row.reminder_type,
    status: row.status,
    sentByName: row.sent_by_name,
    recipientEmail: row.recipient_email,
    missingDocumentLabels: row.missing_document_types.filter(isActiveDocumentType).map((documentType) => formatDocumentTypeLabel(documentType)),
    createdAt: row.created_at,
    sentAt: row.sent_at,
  }));
}

export type OfficePreviewMissingDocumentsResult =
  | { success: true; missingDocuments: MissingDocument[] }
  | { success: false; error: string };

/** Thin re-export boundary — lib/applicants/reminder-service.ts already does the real work; this file exists so every Office-facing read/write goes through lib/office/*, matching this codebase's own module-boundary convention. */
export async function previewOfficeMissingDocumentsRequest(
  applicantId: string,
  officeBranch: Branch,
): Promise<OfficePreviewMissingDocumentsResult> {
  return previewMissingDocumentsForRequest(applicantId, officeBranch);
}

export type OfficeSendMissingDocumentsRequestResult =
  | { success: true; missingDocuments: MissingDocument[] }
  | { success: false; error: string };

export async function sendOfficeDocumentReminderRequest(
  applicantId: string,
  officeUserId: string,
  recipientEmail: string,
  officeBranch: Branch,
): Promise<OfficeSendMissingDocumentsRequestResult> {
  return sendOfficeMissingDocumentsRequest(applicantId, officeUserId, recipientEmail, officeBranch);
}

// ---------------------------------------------------------------------
// Global (cross-applicant) Kommunikationsverlauf
// ---------------------------------------------------------------------
// The dashboard/sidebar-level counterpart to the per-applicant read
// above, mirroring listOfficeExportHistory's own architecture exactly
// (lib/office/export-history-service.ts): a single paginated RPC
// returning `(items jsonb, total_count bigint)`, unwrapped and mapped
// to camelCase here, plus a small `parse*Page` URL-param normalizer.

export type OfficeDocumentReminderHistoryListItem = OfficeDocumentReminderEntry & {
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
};

export type OfficeDocumentReminderHistoryListResult = {
  items: OfficeDocumentReminderHistoryListItem[];
  totalCount: number;
  page: number;
  pageSize: number;
};

type OfficeListDocumentReminderHistoryRpcItem = {
  reminder_id: string;
  applicant_id: string;
  first_name: string | null;
  last_name: string | null;
  reminder_type: OfficeDocumentReminderType;
  status: OfficeDocumentReminderStatus;
  recipient_email: string;
  missing_document_types: string[];
  sent_by_name: string | null;
  created_at: string;
  sent_at: string | null;
};

type OfficeListDocumentReminderHistoryRpcRow = {
  items: OfficeListDocumentReminderHistoryRpcItem[];
  total_count: number | string;
};

const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_SIZE = 25;
const LIST_GENERIC_ERROR_MESSAGE = "Failed to list office document reminder history";

/**
 * Loads one page of reminder/Nachreichung history across every
 * applicant, newest first, via office_list_document_reminder_history
 * (SECURITY DEFINER, service_role-only) — the global counterpart to
 * getOfficeApplicantDocumentReminders above. Mirrors
 * listOfficeExportHistory()'s own contract exactly: applicantId/
 * firstName/lastName are returned raw (not concatenated), formatted the
 * same way every other Office list already formats a name
 * (formatApplicantName()); sent_by is already resolved to a name by the
 * RPC itself. Throws on any RPC/infrastructure failure or a response
 * that doesn't match the RPC's guaranteed one-row shape — never returns
 * an empty/null result to signal one, same distinction
 * listOfficeExportHistory() itself establishes.
 */
export async function listOfficeDocumentReminderHistory(
  officeBranch: Branch,
  page: number = DEFAULT_PAGE,
  pageSize: number = DEFAULT_PAGE_SIZE,
  search: string | null = null,
): Promise<OfficeDocumentReminderHistoryListResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_list_document_reminder_history", {
    p_page: page,
    p_page_size: pageSize,
    p_office_branch: officeBranch,
    p_search: search,
  });

  if (error) {
    console.error(LIST_GENERIC_ERROR_MESSAGE, { code: error.code ?? "UNKNOWN" });
    throw new Error(LIST_GENERIC_ERROR_MESSAGE);
  }

  const rows = data as OfficeListDocumentReminderHistoryRpcRow[] | null;
  const row = rows?.length === 1 ? rows[0] : undefined;
  if (!row || !Array.isArray(row.items) || row.total_count === undefined || row.total_count === null) {
    console.error(LIST_GENERIC_ERROR_MESSAGE, { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error(LIST_GENERIC_ERROR_MESSAGE);
  }

  return {
    items: row.items.map((item) => ({
      reminderId: item.reminder_id,
      applicantId: item.applicant_id,
      firstName: item.first_name,
      lastName: item.last_name,
      reminderType: item.reminder_type,
      status: item.status,
      recipientEmail: item.recipient_email,
      missingDocumentLabels: item.missing_document_types.filter(isActiveDocumentType).map((documentType) => formatDocumentTypeLabel(documentType)),
      sentByName: item.sent_by_name,
      createdAt: item.created_at,
      sentAt: item.sent_at,
    })),
    totalCount: Number(row.total_count),
    page,
    pageSize,
  };
}

const VALID_PAGE_PATTERN = /^\d+$/;

/**
 * Normalizes a raw `?page=` URL search param into a safe page number —
 * same "degrade to a safe default rather than reach the RPC with a bad
 * value" posture as parseExportHistoryPage/parseApplicantListParams. A
 * malformed/negative/non-numeric value falls back to page 1, never
 * reaches office_list_document_reminder_history as-is.
 */
export function parseDocumentReminderHistoryPage(raw: string | string[] | undefined): number {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || !VALID_PAGE_PATTERN.test(value)) {
    return DEFAULT_PAGE;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : DEFAULT_PAGE;
}
