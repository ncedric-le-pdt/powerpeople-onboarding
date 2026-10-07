/**
 * Privacy-safe diagnostic for a failed Resend send.
 *
 * Resend's error is `{ name, message, statusCode }`, and `message` can
 * echo request values (recipient, sender, URLs). This helper therefore
 * never returns or copies any part of the message: every output field is
 * a value chosen from a fixed allowlist in this file. A provider name
 * outside the known list is reported as "unrecognized", a status code
 * outside the HTTP range as null, and a message that matches no known
 * pattern degrades to a generic classification.
 */

export type ResendErrorClassification =
  | "invalid_recipient"
  | "invalid_sender"
  | "invalid_parameter"
  | "missing_required_field"
  | "unverified_sender_domain"
  | "recipient_restricted"
  | "idempotency"
  | "rate_limit"
  | "quota"
  | "provider_internal"
  | "authentication"
  | "unknown_validation"
  | "unknown";

export type ResendErrorDiagnostic = {
  code: string;
  statusCode: number | null;
  classification: ResendErrorClassification;
};

// Error names as declared by the installed resend SDK (RESEND_ERROR_CODE_KEY).
const NAME_CLASSIFICATION: Record<string, ResendErrorClassification | "message_dependent"> = {
  validation_error: "message_dependent",
  invalid_parameter: "invalid_parameter",
  invalid_attachment: "invalid_parameter",
  invalid_region: "invalid_parameter",
  missing_required_field: "missing_required_field",
  invalid_from_address: "invalid_sender",
  invalid_idempotency_key: "idempotency",
  invalid_idempotent_request: "idempotency",
  concurrent_idempotent_requests: "idempotency",
  rate_limit_exceeded: "rate_limit",
  monthly_quota_exceeded: "quota",
  daily_quota_exceeded: "quota",
  internal_server_error: "provider_internal",
  application_error: "provider_internal",
  missing_api_key: "authentication",
  restricted_api_key: "authentication",
  invalid_api_key: "authentication",
  invalid_access: "authentication",
  security_error: "authentication",
  not_found: "unknown",
  method_not_allowed: "unknown",
};

const FIELD_PATTERN = /`(to|cc|bcc|from|reply_to|subject|html|text|headers|tags|attachments)`/gi;
const RECIPIENT_FIELDS = new Set(["to", "cc", "bcc"]);

function classifyValidationMessage(message: string): ResendErrorClassification {
  if (/domain is not verified/i.test(message)) {
    return "unverified_sender_domain";
  }
  if (/only send testing emails to your own email/i.test(message)) {
    return "recipient_restricted";
  }

  const fields = new Set(Array.from(message.matchAll(FIELD_PATTERN), (match) => match[1].toLowerCase()));
  if (fields.size === 0) {
    return "unknown_validation";
  }
  if (fields.size === 1) {
    const [field] = Array.from(fields);
    if (RECIPIENT_FIELDS.has(field)) return "invalid_recipient";
    if (field === "from") return "invalid_sender";
  }
  return "invalid_parameter";
}

export function classifyResendError(error: {
  name?: unknown;
  message?: unknown;
  statusCode?: unknown;
}): ResendErrorDiagnostic {
  const name = typeof error.name === "string" ? error.name : "";
  const known = Object.prototype.hasOwnProperty.call(NAME_CLASSIFICATION, name);

  const statusCode =
    typeof error.statusCode === "number" &&
    Number.isInteger(error.statusCode) &&
    error.statusCode >= 100 &&
    error.statusCode <= 599
      ? error.statusCode
      : null;

  let classification: ResendErrorClassification = "unknown";
  if (known) {
    const mapped = NAME_CLASSIFICATION[name];
    classification =
      mapped === "message_dependent"
        ? classifyValidationMessage(typeof error.message === "string" ? error.message : "")
        : mapped;
  }

  return { code: known ? name : "unrecognized", statusCode, classification };
}
