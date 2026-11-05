import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { generateResumeToken, hashResumeToken } from "@/lib/applicants/tokens";
import { buildInformationRequestUrl } from "@/lib/information-requests/links";
import {
  INFORMATION_REQUEST_MESSAGE_MAX_LENGTH,
  informationRequestExpiry,
} from "@/lib/information-requests/config";
import { sendInformationRequestEmail } from "@/lib/email/send-information-request-email";
import type { Branch } from "@/lib/data/branches";
import type { OfficeTransitionedWorkflowState } from "@/lib/office/applicant-workflow-service";
import type { OfficeInformationRequestSnapshot } from "@/lib/office/information-request-snapshot";

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";
const NOT_FOUND_MESSAGE = "Diese Informationsanfrage wurde nicht gefunden.";
const NOT_SUBMITTED_MESSAGE = "Die Bewerbung wurde noch nicht eingereicht.";
const MESSAGE_REQUIRED_MESSAGE = "Bitte geben Sie eine Nachricht ein.";
const MESSAGE_TOO_LONG_MESSAGE = `Die Nachricht darf höchstens ${INFORMATION_REQUEST_MESSAGE_MAX_LENGTH} Zeichen lang sein.`;
const MISSING_EMAIL_MESSAGE = "Für diese Bewerber:in ist keine gültige E-Mail-Adresse hinterlegt.";
const NOT_RETRYABLE_MESSAGE = "Diese Anfrage kann nicht erneut gesendet werden.";
const IN_FLIGHT_MESSAGE = "Die E-Mail wird gerade gesendet. Bitte versuchen Sie es in einigen Minuten erneut.";
const NOT_ANSWERED_MESSAGE = "Die Anfrage wurde noch nicht beantwortet.";

function logFailure(operation: string, code: string | undefined | null) {
  // Fixed operation string + error code only: never tokens, hashes, messages, emails.
  console.error(operation, { code: code ?? "UNKNOWN" });
}

export type InformationRequestStatus = "awaiting" | "answered" | "resolved";
export type InformationRequestDeliveryStatus = "pending" | "sent" | "failed" | "unknown";

export type OfficeInformationRequestEntry = {
  requestId: string;
  message: string;
  recipientEmail: string;
  requestedByName: string | null;
  createdAt: string;
  tokenExpiresAt: string;
  /** The response link can no longer be used (expired or closed after a failed delivery) and no answer came in. */
  linkExpired: boolean;
  deliveryStatus: InformationRequestDeliveryStatus;
  deliveryAttempts: number;
  lastDeliveryAttemptAt: string | null;
  sentAt: string | null;
  lastErrorCode: string | null;
  answer: string | null;
  answeredAt: string | null;
  resolvedAt: string | null;
  resolvedByName: string | null;
  status: InformationRequestStatus;
};

type RequestRpcRow = {
  request_id: string;
  message: string;
  recipient_email: string;
  requested_by_name: string | null;
  created_at: string;
  token_expires_at: string;
  delivery_status: InformationRequestDeliveryStatus;
  delivery_attempts: number;
  last_delivery_attempt_at: string | null;
  sent_at: string | null;
  last_error_code: string | null;
  answer: string | null;
  answered_at: string | null;
  resolved_at: string | null;
  resolved_by_name: string | null;
  status: InformationRequestStatus;
};

/**
 * Request history of one applicant, newest first, via
 * office_get_applicant_information_requests (SECURITY DEFINER,
 * service_role-only, branch-scoped). Any RPC error throws a generic Error
 * for the existing app/office/error.tsx boundary, never a silently empty
 * list.
 */
export async function getOfficeApplicantInformationRequests(
  applicantId: string,
  officeBranch: Branch,
): Promise<OfficeInformationRequestEntry[]> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_applicant_information_requests", {
    p_applicant_id: applicantId,
    p_office_branch: officeBranch,
  });

  if (error) {
    logFailure("Failed to load office applicant information requests", error.code);
    throw new Error("Failed to load office applicant information requests");
  }

  const now = Date.now();
  return ((data ?? []) as RequestRpcRow[]).map((row) => ({
    requestId: row.request_id,
    message: row.message,
    recipientEmail: row.recipient_email,
    requestedByName: row.requested_by_name,
    createdAt: row.created_at,
    tokenExpiresAt: row.token_expires_at,
    linkExpired: row.answered_at === null && new Date(row.token_expires_at).getTime() <= now,
    deliveryStatus: row.delivery_status,
    deliveryAttempts: row.delivery_attempts,
    lastDeliveryAttemptAt: row.last_delivery_attempt_at,
    sentAt: row.sent_at,
    lastErrorCode: row.last_error_code,
    answer: row.answer,
    answeredAt: row.answered_at,
    resolvedAt: row.resolved_at,
    resolvedByName: row.resolved_by_name,
    status: row.status,
  }));
}

/** The history plus the time it was read; throws like getOfficeApplicantInformationRequests. */
export async function getOfficeInformationRequestSnapshot(
  applicantId: string,
  officeBranch: Branch,
): Promise<OfficeInformationRequestSnapshot> {
  const fetchedAt = Date.now();
  const requests = await getOfficeApplicantInformationRequests(applicantId, officeBranch);
  return { requests, fetchedAt };
}

/**
 * What the email attempt amounted to:
 *   sent         the provider accepted it and that was recorded.
 *   failed       confirmed not sent.
 *   unknown      the email may or may not exist.
 *   not_recorded the provider accepted it but recording failed; the delivery
 *                stays 'pending' in the database and is closed as 'unknown'
 *                later. Never shown as sent.
 */
export type InformationRequestDelivery = "sent" | "failed" | "unknown" | "not_recorded";

export type OfficeCreateInformationRequestResult =
  | {
      success: true;
      requestId: string;
      /** null: a repeat of an already created request, nothing was sent. */
      delivery: InformationRequestDelivery | null;
      /** Set only when this call moved the Prüfstatus (new/supplied -> missing_info_requested). */
      workflow: OfficeTransitionedWorkflowState | null;
    }
  | { success: false; error: string };

type CreateRpcRow = {
  outcome: string;
  request_id: string | null;
  delivery_id: string | null;
  recipient_email: string | null;
  expires_at: string | null;
  workflow_transitioned: boolean | null;
};

type RedeliveryRpcRow = {
  outcome: string;
  delivery_id: string | null;
  recipient_email: string | null;
  expires_at: string | null;
};

/**
 * Sends the email of an already claimed delivery and records the outcome.
 * Only a confirmed provider acceptance is recorded as 'sent'.
 */
async function deliverClaimed(input: {
  deliveryId: string;
  rawToken: string;
  message: string;
  recipientEmail: string;
  expiresAt: Date;
  officeUserId: string;
}): Promise<InformationRequestDelivery> {
  let responseUrl: string;
  try {
    responseUrl = buildInformationRequestUrl(input.rawToken);
  } catch {
    // Nothing was sent, so this is a confirmed failure.
    logFailure("Failed to build information request link", "INVALID_URL_CONFIG");
    return (await finalize(input.deliveryId, input.officeUserId, "failed", null, "INVALID_URL_CONFIG")) ? "failed" : "not_recorded";
  }

  const sendResult = await sendInformationRequestEmail({
    message: input.message,
    responseUrl,
    expiresAt: input.expiresAt,
    recipientEmail: input.recipientEmail,
    idempotencyKey: `information-request:${input.deliveryId}`,
  });

  if (sendResult.status === "rejected") {
    return (await finalize(input.deliveryId, input.officeUserId, "failed", null, sendResult.code)) ? "failed" : "not_recorded";
  }
  if (sendResult.status === "unknown") {
    return (await finalize(input.deliveryId, input.officeUserId, "unknown", null, sendResult.code)) ? "unknown" : "not_recorded";
  }
  return (await finalize(input.deliveryId, input.officeUserId, "sent", sendResult.messageId, null)) ? "sent" : "not_recorded";
}

async function finalize(
  deliveryId: string,
  officeUserId: string,
  outcome: "sent" | "failed" | "unknown",
  providerMessageId: string | null,
  errorCode: string | null,
): Promise<boolean> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_finalize_information_request_delivery", {
    p_delivery_id: deliveryId,
    p_office_user_id: officeUserId,
    p_outcome: outcome,
    p_provider_message_id: providerMessageId,
    p_error_code: errorCode,
  });
  if (error) {
    logFailure("Failed to finalize information request delivery", error.code);
    return false;
  }
  if (data !== "recorded") {
    logFailure("Failed to finalize information request delivery", "NOT_CLAIMED");
    return false;
  }
  return true;
}

/**
 * Office creates an information request and emails the response link.
 * officeUserId / officeBranch must be the server-verified session's values.
 *
 * Flow: create (RPC, one transaction: request + claimed delivery + workflow
 * transition when applicable) -> send (provider) -> finalize (RPC).
 * requestKey makes a repeated submit of the same dialog a no-op: it returns
 * the existing request and sends nothing.
 */
export async function createOfficeInformationRequest(input: {
  applicantId: string;
  message: string;
  requestKey: string;
  officeUserId: string;
  officeBranch: Branch;
}): Promise<OfficeCreateInformationRequestResult> {
  const message = input.message.trim();
  if (message === "") return { success: false, error: MESSAGE_REQUIRED_MESSAGE };
  if (message.length > INFORMATION_REQUEST_MESSAGE_MAX_LENGTH) return { success: false, error: MESSAGE_TOO_LONG_MESSAGE };

  const rawToken = generateResumeToken();
  const expiresAt = informationRequestExpiry();

  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_create_information_request", {
    p_applicant_id: input.applicantId,
    p_office_user_id: input.officeUserId,
    p_office_branch: input.officeBranch,
    p_message: message,
    p_request_key: input.requestKey,
    p_token_hash: hashResumeToken(rawToken),
    p_expires_at: expiresAt.toISOString(),
  });

  if (error) {
    if (error.code === "P0002") return { success: false, error: "Diese Bewerber:in wurde nicht gefunden." };
    if (error.code === "P0003") return { success: false, error: NOT_SUBMITTED_MESSAGE };
    logFailure("Failed to create information request", error.code);
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const row = (data as CreateRpcRow[] | null)?.[0];
  if (!row) {
    logFailure("Failed to create information request", "UNEXPECTED_RESPONSE_SHAPE");
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  if (row.outcome === "duplicate_request" && row.request_id) {
    return { success: true, requestId: row.request_id, delivery: null, workflow: null };
  }
  if (row.outcome === "missing_email" || row.outcome === "invalid_email") {
    return { success: false, error: MISSING_EMAIL_MESSAGE };
  }
  if (row.outcome !== "created" || !row.request_id || !row.delivery_id || !row.recipient_email || !row.expires_at) {
    logFailure("Failed to create information request", "UNEXPECTED_OUTCOME");
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const delivery = await deliverClaimed({
    deliveryId: row.delivery_id,
    rawToken,
    message,
    recipientEmail: row.recipient_email,
    expiresAt: new Date(row.expires_at),
    officeUserId: input.officeUserId,
  });

  return {
    success: true,
    requestId: row.request_id,
    delivery,
    workflow: row.workflow_transitioned
      ? { status: "missing_info_requested", newClarificationReason: message }
      : null,
  };
}

export type OfficeRetryInformationRequestResult =
  | { success: true; delivery: InformationRequestDelivery }
  | { success: false; error: string };

/**
 * Sends the email of a request again after a failed or unconfirmed delivery.
 * A new token replaces the old one. Not possible once the request was
 * answered or its email was confirmed as sent.
 */
export async function retryOfficeInformationRequestDelivery(input: {
  applicantId: string;
  requestId: string;
  officeUserId: string;
  officeBranch: Branch;
}): Promise<OfficeRetryInformationRequestResult> {
  // The message is read from the database (scoped to the Office branch), never taken from the browser.
  const entries = await getOfficeApplicantInformationRequests(input.applicantId, input.officeBranch);
  const entry = entries.find((candidate) => candidate.requestId === input.requestId);
  if (!entry) return { success: false, error: NOT_FOUND_MESSAGE };

  const rawToken = generateResumeToken();
  const expiresAt = informationRequestExpiry();

  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_claim_information_request_redelivery", {
    p_request_id: input.requestId,
    p_applicant_id: input.applicantId,
    p_office_user_id: input.officeUserId,
    p_office_branch: input.officeBranch,
    p_token_hash: hashResumeToken(rawToken),
    p_expires_at: expiresAt.toISOString(),
  });

  if (error) {
    if (error.code === "P0002") return { success: false, error: NOT_FOUND_MESSAGE };
    logFailure("Failed to claim information request redelivery", error.code);
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const row = (data as RedeliveryRpcRow[] | null)?.[0];
  if (!row) {
    logFailure("Failed to claim information request redelivery", "UNEXPECTED_RESPONSE_SHAPE");
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }
  if (row.outcome === "in_flight") return { success: false, error: IN_FLIGHT_MESSAGE };
  if (row.outcome === "not_retryable") return { success: false, error: NOT_RETRYABLE_MESSAGE };
  if (row.outcome !== "claimed" || !row.delivery_id || !row.recipient_email || !row.expires_at) {
    logFailure("Failed to claim information request redelivery", "UNEXPECTED_OUTCOME");
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const delivery = await deliverClaimed({
    deliveryId: row.delivery_id,
    rawToken,
    message: entry.message,
    recipientEmail: row.recipient_email,
    expiresAt: new Date(row.expires_at),
    officeUserId: input.officeUserId,
  });
  return { success: true, delivery };
}

export type OfficeResolveInformationRequestResult = { success: true } | { success: false; error: string };

/** Office marks an answered request as resolved after reading the answer. Repeating it is a no-op success. */
export async function resolveOfficeInformationRequest(input: {
  applicantId: string;
  requestId: string;
  officeUserId: string;
  officeBranch: Branch;
}): Promise<OfficeResolveInformationRequestResult> {
  const supabase = createAdminClient();
  const { error } = await supabase.rpc("office_resolve_information_request", {
    p_request_id: input.requestId,
    p_applicant_id: input.applicantId,
    p_office_user_id: input.officeUserId,
    p_office_branch: input.officeBranch,
  });

  if (error) {
    if (error.code === "P0002") return { success: false, error: NOT_FOUND_MESSAGE };
    if (error.code === "P0003") return { success: false, error: NOT_ANSWERED_MESSAGE };
    logFailure("Failed to resolve information request", error.code);
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }
  return { success: true };
}
