// Diagnostic-only, whitelist-based summary of a Zvoove ProblemDetails
// (RFC 7807/9457) response body — the documented 400 response shape for
// candidate Kontakt creation (POST /temp-staffing-de/v2/candidates/{id}/contacts).
//
// Pure: no I/O, no logging. The raw parsed body never leaves this module —
// only the fields below, each independently validated or sanitized, are
// ever copied into the returned summary:
//
//   - status           integer 100–599 only
//   - type             a tightly validated static URI (or "about:blank")
//   - title            control characters removed, e-mail addresses and
//                      long digit runs redacted, length capped
//   - validationFields ASP.NET-style `errors` object KEYS only (never the
//                      messages), strictly pattern-checked, at most 20
//   - traceId          strict identifier pattern, length capped
//   - detailPresent /  whether `detail` exists and how long it is —
//     detailLength     never its content, which may echo submitted values
//
// `instance` and every other (additional) property are deliberately
// dropped.

export type ZvooveProblemSummary = {
  status?: number;
  type?: string;
  title?: string;
  validationFields?: string[];
  traceId?: string;
  detailPresent: boolean;
  detailLength?: number;
};

const TYPE_PATTERN = /^https?:\/\/[A-Za-z0-9._~:/#-]{1,200}$/;
const TRACE_ID_PATTERN = /^[A-Za-z0-9|:._-]{1,128}$/;
const VALIDATION_FIELD_PATTERN = /^[A-Za-z0-9_.$[\]]{1,64}$/;
/** True for a value that is safe to log as a zvoove request/trace identifier. */
export function isSafeTraceId(value: string): boolean {
  return TRACE_ID_PATTERN.test(value);
}

const MAX_VALIDATION_FIELDS = 20;
const MAX_TITLE_LENGTH = 120;
const MAX_DETAIL_LENGTH = 100_000;

const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}]/gu;
const EMAIL_ADDRESS = /[^\s@]+@[^\s@]+/g;
const LONG_DIGIT_RUN = /\d{4,}/g;

function sanitizeTitle(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const sanitized = value
    .replace(CONTROL_CHARACTERS, " ")
    .replace(EMAIL_ADDRESS, "[email]")
    .replace(LONG_DIGIT_RUN, "[n]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TITLE_LENGTH);
  return sanitized === "" ? undefined : sanitized;
}

function sanitizeType(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  return value === "about:blank" || TYPE_PATTERN.test(value) ? value : undefined;
}

function sanitizeValidationFields(value: unknown): string[] | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  // Keys only — the per-field message arrays are never read.
  const fields = [...new Set(Object.keys(value).filter((key) => VALIDATION_FIELD_PATTERN.test(key)))].slice(
    0,
    MAX_VALIDATION_FIELDS,
  );
  return fields.length > 0 ? fields : undefined;
}

/**
 * Returns `undefined` for anything that is not a plain JSON object
 * (null, arrays, primitives) — there is no ProblemDetails to summarize.
 */
export function summarizeProblemDetails(raw: unknown): ZvooveProblemSummary | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const body = raw as Record<string, unknown>;

  const summary: ZvooveProblemSummary = { detailPresent: false };

  if (typeof body.status === "number" && Number.isInteger(body.status) && body.status >= 100 && body.status <= 599) {
    summary.status = body.status;
  }

  const type = sanitizeType(body.type);
  if (type !== undefined) summary.type = type;

  const title = sanitizeTitle(body.title);
  if (title !== undefined) summary.title = title;

  const validationFields = sanitizeValidationFields(body.errors);
  if (validationFields !== undefined) summary.validationFields = validationFields;

  if (typeof body.traceId === "string" && TRACE_ID_PATTERN.test(body.traceId)) {
    summary.traceId = body.traceId;
  }

  if (typeof body.detail === "string" && body.detail.length > 0) {
    summary.detailPresent = true;
    summary.detailLength = Math.min(body.detail.length, MAX_DETAIL_LENGTH);
  }

  return summary;
}
