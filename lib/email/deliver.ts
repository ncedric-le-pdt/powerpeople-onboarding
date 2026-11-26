import "server-only";
import { randomUUID } from "node:crypto";
import { getResendClient } from "@/lib/email/client";
import { EMAIL_LANGUAGE, resolveEmailSender, type EmailSender } from "@/lib/email/config";
import { classifyResendError, type ResendErrorClassification } from "@/lib/email/resend-error-diagnostic";
import type { RenderedEmail } from "@/lib/email/layout";

/**
 * The one place every outgoing PowerPeople email passes through.
 *
 * Responsibilities: sender identity, Reply-To, the few standards headers
 * the provider does not add itself, header-injection protection, safe
 * logging and a provider outcome that distinguishes "accepted",
 * "rejected" and "unknown". Message-ID, Date, MIME structure
 * (multipart/alternative from html + text), Return-Path and DKIM are all
 * produced by the provider and deliberately NOT forged here.
 *
 * "accepted" means the provider took the message. It is not evidence of
 * delivery to, or inbox placement at, the recipient.
 *
 * Never logs the recipient, the content, links or tokens.
 */

export type EmailType =
  | "zvoove_invitation"
  | "invitation_reminder"
  | "document_reminder"
  | "infection_protection_reminder"
  | "office_missing_documents_request"
  | "document_rejection"
  | "information_request"
  | "applicant_recovery"
  | "belehrung_invitation"
  | "lohn_rejection_branch_notification";

/** Bump when a template's wording or structure changes; surfaced as a provider tag and in logs. */
export const EMAIL_TEMPLATE_VERSION = "2026-11-v2";

/**
 * `code` is a privacy-safe allowlisted value. `providerErrorName` is the
 * SDK's own error name, kept only for the two legacy senders that persist
 * it verbatim (Zvoove invitation, invitation reminder); never logged.
 */
export type DeliveryOutcome =
  | { status: "accepted"; messageId: string | null; correlationId: string }
  | { status: "rejected"; code: string; providerErrorName: string | null; correlationId: string }
  | { status: "unknown"; code: string; providerErrorName: string | null; correlationId: string };

export type DeliverEmailInput = {
  type: EmailType;
  recipientEmail: string;
  /** Builds the content. Runs inside the guarded section: a throw becomes `rejected: INVALID_CONTENT` / `INVALID_LINK`. */
  build: () => RenderedEmail;
  /** Provider idempotency key; omit for sends that must stay repeatable. */
  idempotencyKey?: string;
  /**
   * True for system-initiated sends (timers, state changes). False for
   * sends a person triggers directly (Office button, applicant request),
   * which RFC 3834 does not classify as auto-generated.
   */
  automated: boolean;
  /** Fixed, PII-free operation string used for the error log line. */
  operationName: string;
  /**
   * Only for senders that freeze a message and must repeat it unchanged
   * across attempts: the sender identity and template version stored with
   * that message. Omitted everywhere else (current configuration applies).
   */
  frozen?: { sender: EmailSender; templateVersion: string };
};

const FORBIDDEN_HEADER_CHARS = /[\r\n\u0000]/;

function isUncertain(classification: ResendErrorClassification, statusCode: number | null): boolean {
  return (
    classification === "provider_internal" ||
    classification === "idempotency" ||
    (statusCode !== null && statusCode >= 500)
  );
}

export async function deliverEmail(input: DeliverEmailInput): Promise<DeliveryOutcome> {
  const correlationId = randomUUID();
  const rejected = (code: string): DeliveryOutcome => {
    console.error(input.operationName, { code, correlationId });
    return { status: "rejected", code, providerErrorName: null, correlationId };
  };

  const recipientEmail = input.recipientEmail.trim().toLowerCase();
  if (!recipientEmail || FORBIDDEN_HEADER_CHARS.test(recipientEmail)) {
    return rejected("INVALID_INPUT");
  }

  const sender = input.frozen?.sender ?? resolveEmailSender();
  if (!sender) {
    return rejected("MISSING_SENDER_CONFIG");
  }

  let resend;
  try {
    resend = getResendClient();
  } catch {
    return rejected("MISSING_API_KEY_CONFIG");
  }

  let content: RenderedEmail;
  try {
    content = input.build();
  } catch (error) {
    return rejected(error instanceof Error && error.message === "INVALID_LINK" ? "INVALID_LINK" : "INVALID_CONTENT");
  }
  if (!content.subject || FORBIDDEN_HEADER_CHARS.test(content.subject) || !content.html || !content.text) {
    return rejected("INVALID_CONTENT");
  }

  const templateVersion = input.frozen?.templateVersion ?? EMAIL_TEMPLATE_VERSION;
  const headers: Record<string, string> = { "Content-Language": EMAIL_LANGUAGE };
  if (input.automated) {
    headers["Auto-Submitted"] = "auto-generated";
  }

  try {
    const { data, error } = await resend.emails.send(
      {
        from: sender.from,
        to: recipientEmail,
        ...(sender.replyTo ? { replyTo: sender.replyTo } : {}),
        subject: content.subject,
        html: content.html,
        text: content.text,
        headers,
        // Tag values are restricted to ASCII letters, digits, "_" and "-".
        tags: [
          { name: "email_type", value: input.type },
          { name: "template_version", value: templateVersion },
        ],
      },
      input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : undefined,
    );

    if (error) {
      const diagnostic = classifyResendError(error);
      console.error(input.operationName, {
        code: diagnostic.code,
        classification: diagnostic.classification,
        statusCode: diagnostic.statusCode,
        correlationId,
      });
      return {
        status: isUncertain(diagnostic.classification, diagnostic.statusCode) ? "unknown" : "rejected",
        code: diagnostic.code,
        providerErrorName: typeof error.name === "string" ? error.name : null,
        correlationId,
      };
    }

    // Provider acceptance only. Delivery, bounce and spam placement are not known here.
    console.info("Email accepted by provider", {
      emailType: input.type,
      templateVersion,
      providerMessageId: data?.id ?? null,
      correlationId,
    });
    return { status: "accepted", messageId: data?.id ?? null, correlationId };
  } catch {
    console.error(input.operationName, { code: "SEND_THREW", correlationId });
    return { status: "unknown", code: "SEND_THREW", providerErrorName: null, correlationId };
  }
}
