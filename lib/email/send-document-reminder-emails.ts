import "server-only";
import { deliverEmail, type EmailType } from "@/lib/email/deliver";
import {
  buildDocumentReminderEmail,
  buildInfectionProtectionReminderEmail,
  type DocumentReminderEmailInput,
} from "@/lib/email/templates/document-reminder";
import { buildDocumentRejectionEmail, type DocumentRejectionEmailInput } from "@/lib/email/templates/document-rejection";
import {
  buildOfficeMissingDocumentsRequestEmail,
  type OfficeMissingDocumentsRequestEmailInput,
} from "@/lib/email/templates/office-missing-documents-request";
import type { RenderedEmail } from "@/lib/email/layout";

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

export type SendReminderEmailResult =
  | { success: true; messageId: string | null }
  /**
   * `ambiguous` is true whenever the provider outcome is unknown: the request
   * threw (network, timeout), the provider answered with an internal / 5xx error,
   * or it reported an idempotency conflict (including concurrent requests). The
   * email may or may not exist. A caller with a claim/finalize state machine must
   * then leave the claim unresolved instead of recording a definite failure.
   */
  | { success: false; error: string; ambiguous?: boolean };

/**
 * Shared adapter for the reminder email types: sender identity, headers,
 * logging and error classification live in deliverEmail; this only maps its
 * outcome onto the result the reminder services use: success, a definite
 * rejection, or (`ambiguous`) an unknown outcome. Neither failure is success.
 *
 * idempotencyKey is passed to the provider for the automatic reminder and the
 * per-attempt rejection email only. A manual "Nachreichung anfordern" send is
 * intentionally unlimited/repeatable and must never carry a stable key.
 */
async function sendReminderEmail(input: {
  type: EmailType;
  recipientEmail: string;
  build: () => RenderedEmail;
  operationName: string;
  automated: boolean;
  idempotencyKey?: string;
}): Promise<SendReminderEmailResult> {
  const outcome = await deliverEmail(input);
  return outcome.status === "accepted"
    ? { success: true, messageId: outcome.messageId }
    : { success: false, error: GENERIC_ERROR_MESSAGE, ...(outcome.status === "unknown" ? { ambiguous: true } : {}) };
}

export type SendDocumentReminderEmailInput = DocumentReminderEmailInput & {
  recipientEmail: string;
  /**
   * A stable, per-applicant provider idempotency key (never per-attempt).
   * Required: omitting it would silently drop the one guarantee it provides.
   */
  idempotencyKey: string;
};

/** Sends the first automatic reminder email (one day after submission). Does not touch applicant_document_reminders — the caller finalizes the claim (see reminder-service.ts). */
export async function sendDocumentReminderEmail(input: SendDocumentReminderEmailInput): Promise<SendReminderEmailResult> {
  return sendReminderEmail({
    type: "document_reminder",
    recipientEmail: input.recipientEmail,
    build: () =>
      buildDocumentReminderEmail({ resumeUrl: input.resumeUrl, missingDocumentLabels: input.missingDocumentLabels }),
    operationName: "Failed to send automatic document reminder email",
    automated: true,
    idempotencyKey: input.idempotencyKey,
  });
}

/** Sends the second and final automatic reminder (Infektionsschutz document only). Same recording posture as sendDocumentReminderEmail. */
export async function sendInfectionProtectionReminderEmail(
  input: SendDocumentReminderEmailInput,
): Promise<SendReminderEmailResult> {
  return sendReminderEmail({
    type: "infection_protection_reminder",
    recipientEmail: input.recipientEmail,
    build: () =>
      buildInfectionProtectionReminderEmail({
        resumeUrl: input.resumeUrl,
        missingDocumentLabels: input.missingDocumentLabels,
      }),
    operationName: "Failed to send automatic infection protection reminder email",
    automated: true,
    idempotencyKey: input.idempotencyKey,
  });
}

export type SendOfficeMissingDocumentsRequestEmailInput = OfficeMissingDocumentsRequestEmailInput & {
  recipientEmail: string;
};

/** Sends the Office-triggered "Nachreichung anfordern" email. Repeatable by design: no idempotency key. */
export async function sendOfficeMissingDocumentsRequestEmail(
  input: SendOfficeMissingDocumentsRequestEmailInput,
): Promise<SendReminderEmailResult> {
  return sendReminderEmail({
    type: "office_missing_documents_request",
    recipientEmail: input.recipientEmail,
    build: () =>
      buildOfficeMissingDocumentsRequestEmail({
        resumeUrl: input.resumeUrl,
        missingDocumentLabels: input.missingDocumentLabels,
      }),
    operationName: "Failed to send office missing-documents-request email",
    automated: false,
  });
}

export type SendDocumentRejectionEmailInput = DocumentRejectionEmailInput & {
  recipientEmail: string;
  /**
   * Stable per send attempt (reminder row + the recovery token minted for
   * that attempt), so the provider suppresses a duplicate of the same attempt
   * while a deliberate Office retry — which mints a new token — is a new send.
   */
  idempotencyKey: string;
};

/** Sends the email that follows an Office document rejection. The caller finalizes the claim. */
export async function sendDocumentRejectionEmail(input: SendDocumentRejectionEmailInput): Promise<SendReminderEmailResult> {
  return sendReminderEmail({
    type: "document_rejection",
    recipientEmail: input.recipientEmail,
    build: () =>
      buildDocumentRejectionEmail({
        resumeUrl: input.resumeUrl,
        documentLabel: input.documentLabel,
        rejectionReason: input.rejectionReason,
      }),
    operationName: "Failed to send document rejection email",
    automated: false,
    idempotencyKey: input.idempotencyKey,
  });
}
