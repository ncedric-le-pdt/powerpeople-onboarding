import { isSafeTraceId, type ZvooveProblemSummary } from "./problem-details";
import type { ZvooveError, ZvooveErrorCode } from "./errors";

// The one place a ZvooveError becomes log fields. Allowlist only: every field
// is rebuilt from a closed vocabulary or a validated number/identifier — never
// the error object itself, a message, URL, header, response body or any
// applicant-derived value.

/** Why a paged list could not be proven complete. Closed vocabulary, safe to log. */
export type ListIssue =
  | "page_failed"
  | "invalid_page"
  | "metadata_inconsistent"
  | "count_mismatch"
  | "duplicate_records"
  | "conflicting_duplicate"
  | "too_many_pages"
  | "uncomparable_records";

/** The closed list-issue vocabulary, as persisted in applicant_zvoove_document_exports.failure_detail. */
export const LIST_ISSUES: readonly ListIssue[] = [
  "page_failed",
  "invalid_page",
  "metadata_inconsistent",
  "count_mismatch",
  "duplicate_records",
  "conflicting_duplicate",
  "too_many_pages",
  "uncomparable_records",
];

export type ZvooveFailureFields = {
  errorCode: ZvooveErrorCode | "unknown";
  /** Present when a paged read failed closed because the pages did not add up (never a message or content). */
  listIssue?: ListIssue;
  /** 0-based page at which the issue was found, and the page count announced by the first page. */
  listPage?: number;
  listTotalPages?: number;
  httpStatus?: number;
  durationMs?: number;
  timeoutMs?: number;
  retryAfterSec?: number;
  traceId?: string;
  problem?: ZvooveProblemSummary;
};

const KNOWN_CODES: Record<ZvooveErrorCode, true> = {
  configuration_error: true,
  unauthorized: true,
  forbidden: true,
  not_found: true,
  rate_limited: true,
  timeout: true,
  network_error: true,
  invalid_response: true,
  server_error: true,
  unexpected_status: true,
};

function boundedInt(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}

/** Never throws; an unreadable error yields `{ errorCode: "unknown" }`. */
export function failureFields(error: ZvooveError): ZvooveFailureFields {
  try {
    const fields: ZvooveFailureFields = { errorCode: Object.hasOwn(KNOWN_CODES, error.code) ? error.code : "unknown" };
    const httpStatus = boundedInt(error.status, 100, 599);
    if (httpStatus !== undefined) fields.httpStatus = httpStatus;
    const durationMs = boundedInt(error.durationMs, 0, 3_600_000);
    if (durationMs !== undefined) fields.durationMs = durationMs;
    const timeoutMs = boundedInt(error.timeoutMs, 0, 3_600_000);
    if (timeoutMs !== undefined) fields.timeoutMs = timeoutMs;
    const retryAfterSec = boundedInt(error.retryAfterSec, 0, 86_400);
    if (retryAfterSec !== undefined) fields.retryAfterSec = retryAfterSec;
    if (typeof error.traceId === "string" && isSafeTraceId(error.traceId)) fields.traceId = error.traceId;
    if (error.problem) fields.problem = error.problem;
    return fields;
  } catch {
    return { errorCode: "unknown" };
  }
}

/**
 * What of a failed document-list read is kept in the export row: the closed error code, the HTTP status when
 * there was one, and which list invariant broke (closed vocabulary). Never a message, body or identifier. An
 * unreadable error ("unknown") is simply not recorded.
 */
export function persistedListFailure(failure: ZvooveFailureFields): {
  errorCode?: ZvooveErrorCode;
  errorHttpStatus?: number;
  failureDetail?: ListIssue;
} {
  return {
    ...(failure.errorCode !== "unknown" ? { errorCode: failure.errorCode } : {}),
    ...(failure.httpStatus !== undefined ? { errorHttpStatus: failure.httpStatus } : {}),
    ...(failure.listIssue !== undefined ? { failureDetail: failure.listIssue } : {}),
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOCUMENT_TYPE_PATTERN = /^[a-z0-9_]{1,40}$/;

/**
 * Identifies which export run and which document unit a log line belongs to,
 * without any applicant, document or Zvoove identifier. `attemptId` is the
 * export attempt UUID (the same value PR #125 logs as `correlationId`);
 * `documentType` is the closed document-type vocabulary; `unit` is the
 * ordinal of the document in this run.
 */
export type DocumentLogCorrelation = {
  attemptId?: string | null;
  documentType?: string;
  unit?: number;
};

export function correlationFields(correlation: DocumentLogCorrelation | undefined): {
  correlationId: string | null;
  documentType?: string;
  unit?: number;
} {
  const attemptId = correlation?.attemptId;
  const documentType = correlation?.documentType;
  return {
    correlationId: typeof attemptId === "string" && UUID_PATTERN.test(attemptId) ? attemptId : null,
    ...(typeof documentType === "string" && DOCUMENT_TYPE_PATTERN.test(documentType) ? { documentType } : {}),
    ...(boundedInt(correlation?.unit, 0, 1000) !== undefined ? { unit: correlation?.unit } : {}),
  };
}
