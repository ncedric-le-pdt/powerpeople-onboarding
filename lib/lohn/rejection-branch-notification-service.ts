import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveBranchNotificationRecipient } from "@/lib/config/branch-notification-recipients";
import { resolveEmailSender } from "@/lib/email/config";
import { deliverEmail, EMAIL_TEMPLATE_VERSION, type DeliveryOutcome } from "@/lib/email/deliver";
import { buildLohnRejectionBranchEmail } from "@/lib/email/templates/lohn-rejection-branch";
import { formatDocumentTypeLabel } from "@/lib/office/applicant-detail-labels";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import { toDocumentSide } from "@/lib/onboarding/document-sides";

// Delivery of the internal Niederlassung email for a Lohn rejection. The
// database (20261203090000) creates the row together with the rejection and
// owns every state change; this module only claims a row, builds the message
// once, sends exactly the frozen message and reports the outcome. Nothing
// here can undo or fail a rejection: no exported function ever throws.
//
// Logs carry the notification id and a fixed code, never names, the reason or
// an address.

const BATCH_LIMIT = 10;
const SWEEP_TIME_BUDGET_MS = 20_000;
const OPERATION_NAME = "Failed to send Lohn rejection branch notification";

/** Everything the provider receives, frozen before the first attempt. */
export type FrozenNotificationEmail = {
  to: string;
  from: string;
  replyTo: string | null;
  subject: string;
  html: string;
  text: string;
  templateVersion: string;
};

type ClaimedNotification = {
  notification_id: string;
  claim_token: string;
  generation: number;
  applicant_id: string;
  branch: string | null;
  applicant_first_name: string | null;
  applicant_last_name: string | null;
  document_type: string | null;
  document_side: string | null;
  rejection_reason: string | null;
  rejected_by_name: string | null;
  rejected_at: string;
  payload: FrozenNotificationEmail | null;
};

type Outcome = "accepted" | "rejected" | "unknown" | "blocked";

export type NotificationAttemptResult = Outcome | "none" | "skipped" | "error";

type BuildResult =
  | { ok: true; email: FrozenNotificationEmail }
  | { ok: false; outcome: "rejected" | "blocked"; code: string };

function buildOfficeUrl(applicantId: string): string | null {
  const baseUrl = process.env.NEXT_PUBLIC_APP_URL?.replace(/\/+$/, "");
  return baseUrl ? `${baseUrl}/office/applicants/${encodeURIComponent(applicantId)}` : null;
}

function buildEmail(row: ClaimedNotification): BuildResult {
  if (!row.branch) return { ok: false, outcome: "blocked", code: "BRANCH_MISSING" };
  const to = resolveBranchNotificationRecipient(row.branch);
  if (!to) return { ok: false, outcome: "blocked", code: "BRANCH_UNMAPPED" };

  // Configuration gaps are retryable: nothing was sent and they can be fixed.
  const sender = resolveEmailSender();
  if (!sender) return { ok: false, outcome: "rejected", code: "MISSING_SENDER_CONFIG" };
  const officeUrl = buildOfficeUrl(row.applicant_id);
  if (!officeUrl) return { ok: false, outcome: "rejected", code: "MISSING_APP_URL" };

  if (!row.document_type || !row.rejection_reason) {
    return { ok: false, outcome: "blocked", code: "INCOMPLETE_FACTS" };
  }

  try {
    const content = buildLohnRejectionBranchEmail({
      applicantName: [row.applicant_first_name, row.applicant_last_name].filter(Boolean).join(" ") || "Name nicht erfasst",
      branch: row.branch,
      documentLabel: formatDocumentTypeLabel(row.document_type, toDocumentSide(row.document_side)),
      rejectionReason: row.rejection_reason,
      lohnStaffName: row.rejected_by_name,
      rejectedAt: formatGermanDateTime(row.rejected_at),
      officeUrl,
    });
    return {
      ok: true,
      email: {
        to,
        from: sender.from,
        replyTo: sender.replyTo ?? null,
        ...content,
        templateVersion: EMAIL_TEMPLATE_VERSION,
      },
    };
  } catch (error) {
    const invalidLink = error instanceof Error && error.message === "INVALID_LINK";
    return invalidLink
      ? { ok: false, outcome: "rejected", code: "INVALID_LINK" }
      : { ok: false, outcome: "blocked", code: "INVALID_CONTENT" };
  }
}

/**
 * Only a refusal the provider (or our own pre-send check) names is safe to
 * retry. An error the shared classifier does not recognise may have been
 * accepted, so here it counts as unknown.
 */
function toOutcome(delivery: DeliveryOutcome): { outcome: Outcome; code: string | null; messageId: string | null } {
  if (delivery.status === "accepted") return { outcome: "accepted", code: null, messageId: delivery.messageId };
  const unknown = delivery.status === "unknown" || delivery.code === "unrecognized";
  return { outcome: unknown ? "unknown" : "rejected", code: delivery.code, messageId: null };
}

async function settle(
  row: ClaimedNotification,
  outcome: Outcome,
  code: string | null,
  messageId: string | null,
): Promise<boolean> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("lohn_rejection_notification_settle", {
    p_notification_id: row.notification_id,
    p_claim_token: row.claim_token,
    p_outcome: outcome,
    p_error_code: code,
    p_provider_message_id: messageId,
  });
  if (error || data !== true) {
    // The row stays 'sending' and the next sweep resolves it from the send
    // marker: nothing sent -> retried, possibly sent -> 'unknown'.
    console.error("Failed to record Lohn rejection branch notification outcome", {
      notificationId: row.notification_id,
      outcome,
      code: error?.code ?? "CLAIM_LOST",
    });
    return false;
  }
  if (outcome !== "accepted") {
    console.error(OPERATION_NAME, { notificationId: row.notification_id, outcome, code });
  }
  return true;
}

/** Claims at most one due notification (optionally for one document) and processes it. */
async function processNext(applicantDocumentId: string | null): Promise<NotificationAttemptResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("lohn_rejection_notification_claim", {
    p_applicant_document_id: applicantDocumentId,
  });
  if (error) {
    console.error("Failed to claim Lohn rejection branch notification", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  const row = ((data ?? []) as ClaimedNotification[])[0];
  if (!row) return "none";

  let candidate = row.payload;
  if (!candidate) {
    const built = buildEmail(row);
    if (!built.ok) {
      await settle(row, built.outcome, built.code, null);
      return built.outcome;
    }
    candidate = built.email;
  }

  const begun = await supabase.rpc("lohn_rejection_notification_begin_send", {
    p_notification_id: row.notification_id,
    p_claim_token: row.claim_token,
    p_payload: candidate,
  });
  if (begun.error) {
    console.error("Failed to start Lohn rejection branch notification", {
      notificationId: row.notification_id,
      code: begun.error.code ?? "UNKNOWN",
    });
    return "error";
  }
  const email = begun.data as FrozenNotificationEmail | null;
  if (!email) return "skipped";

  const delivery = await deliverEmail({
    type: "lohn_rejection_branch_notification",
    recipientEmail: email.to,
    build: () => ({ subject: email.subject, html: email.html, text: email.text }),
    idempotencyKey: `lohn-rejection-branch/${row.notification_id}/${row.generation}`,
    automated: true,
    operationName: OPERATION_NAME,
    frozen: {
      sender: { from: email.from, ...(email.replyTo ? { replyTo: email.replyTo } : {}) },
      templateVersion: email.templateVersion,
    },
  });
  const result = toOutcome(delivery);
  await settle(row, result.outcome, result.code, result.messageId);
  return result.outcome;
}

/** First attempt, right after a Lohn rejection. Does nothing when there is nothing due for that document. */
export async function deliverLohnRejectionNotification(applicantDocumentId: string): Promise<NotificationAttemptResult> {
  try {
    return await processNext(applicantDocumentId);
  } catch {
    console.error(OPERATION_NAME, { code: "UNEXPECTED" });
    return "error";
  }
}

export type LohnRejectionNotificationSweepSummary = {
  ok: boolean;
  attempted: number;
  accepted: number;
  /** Rows waiting for a person (see docs/lohn-rejection-notification.md). */
  needsAttention: { unknown: number; failed: number; blocked: number };
};

/**
 * Retries and housekeeping, run by the document-reminders timer. No new send
 * starts after the time budget, or after `sendBefore` (epoch milliseconds),
 * so a long reminder run is not extended; housekeeping always runs.
 */
export async function runLohnRejectionNotificationSweep(
  options: { sendBefore?: number } = {},
): Promise<LohnRejectionNotificationSweepSummary> {
  const summary: LohnRejectionNotificationSweepSummary = {
    ok: true,
    attempted: 0,
    accepted: 0,
    needsAttention: { unknown: 0, failed: 0, blocked: 0 },
  };
  try {
    const supabase = createAdminClient();
    const maintained = await supabase.rpc("lohn_rejection_notification_maintain");
    if (maintained.error) {
      console.error("Failed to maintain Lohn rejection branch notifications", {
        code: maintained.error.code ?? "UNKNOWN",
      });
      return { ...summary, ok: false };
    }
    const counts = (maintained.data as { unknown_count: number; failed_count: number; blocked_count: number }[] | null)?.[0];
    if (counts) {
      summary.needsAttention = {
        unknown: counts.unknown_count,
        failed: counts.failed_count,
        blocked: counts.blocked_count,
      };
      if (counts.unknown_count + counts.failed_count + counts.blocked_count > 0) {
        console.error("Lohn rejection branch notifications need manual attention", summary.needsAttention);
      }
    }

    const stopAt = Math.min(Date.now() + SWEEP_TIME_BUDGET_MS, options.sendBefore ?? Number.POSITIVE_INFINITY);
    while (summary.attempted < BATCH_LIMIT && Date.now() < stopAt) {
      const result = await processNext(null);
      if (result === "none") break;
      if (result === "error") return { ...summary, ok: false };
      summary.attempted += 1;
      if (result === "accepted") summary.accepted += 1;
    }
    return summary;
  } catch {
    console.error(OPERATION_NAME, { code: "SWEEP_UNEXPECTED" });
    return { ...summary, ok: false };
  }
}

export type TestNotificationResult =
  | { status: "accepted"; messageId: string | null }
  | { status: "rejected" | "unknown" | "not_configured"; code: string };

/**
 * The controlled delivery test: fictitious content, sent only to the one
 * server-configured test mailbox. Reads and writes no database row and does
 * not depend on, or change, the switch.
 */
export async function sendLohnRejectionTestNotification(): Promise<TestNotificationResult> {
  const recipient = process.env.LOHN_REJECTION_NOTIFICATION_TEST_RECIPIENT?.trim();
  if (!recipient) return { status: "not_configured", code: "MISSING_TEST_RECIPIENT" };
  const baseUrl = process.env.NEXT_PUBLIC_APP_URL?.replace(/\/+$/, "");
  if (!baseUrl) return { status: "not_configured", code: "MISSING_APP_URL" };

  const delivery = await deliverEmail({
    type: "lohn_rejection_branch_notification",
    recipientEmail: recipient,
    build: () => {
      const content = buildLohnRejectionBranchEmail({
        applicantName: "Test Bewerbung",
        branch: "Test",
        documentLabel: "Testdokument",
        rejectionReason: "Dies ist eine Testnachricht. Es wurde kein Dokument abgelehnt.",
        lohnStaffName: null,
        rejectedAt: formatGermanDateTime(new Date().toISOString()),
        officeUrl: `${baseUrl}/office`,
      });
      return { ...content, subject: `[TEST] ${content.subject}` };
    },
    automated: true,
    operationName: "Failed to send Lohn rejection branch test notification",
  });
  return delivery.status === "accepted"
    ? { status: "accepted", messageId: delivery.messageId }
    : { status: delivery.status, code: delivery.code };
}
