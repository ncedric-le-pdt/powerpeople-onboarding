import type { ZvooveProblemSummary } from "./problem-details";

// Closed error model for every Zvoove call. Deliberately carries only a
// code, (where applicable) the HTTP status, and — for a write rejected
// with HTTP 400 only — an optional, explicitly whitelisted and sanitized
// diagnostic summary of the documented ProblemDetails body (see
// problem-details.ts). Never a RAW response body, header value, or API
// key, so it's always safe to log or return as-is.
//
// Callers (the future resource resolver in particular) must be able to
// tell a genuine "this resource doesn't exist" (not_found) apart from
// every other failure mode — none of unauthorized/forbidden/
// rate_limited/timeout/network_error/invalid_response/server_error/
// unexpected_status ever mean "doesn't exist," only "the lookup itself
// failed," and must never be treated as if they did.
export type ZvooveErrorCode =
  | "configuration_error"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "timeout"
  | "network_error"
  | "invalid_response"
  | "server_error"
  | "unexpected_status";

// Diagnostic-only refinement of `invalid_response` (never changes the code):
// the body was not valid JSON, or was valid JSON that failed schema
// validation. Set explicitly only where the schema check happens; see
// outbound/identity-read-diagnostic.ts for how an absent value is read.
export type ZvooveResponseFailure = "invalid_json" | "schema_validation_failed";

export type ZvooveError = {
  code: ZvooveErrorCode;
  status?: number;
  problem?: ZvooveProblemSummary;
  responseFailure?: ZvooveResponseFailure;
  /** Schema field paths, issue codes and received JSON types of a failed schema check (never values). */
  schemaIssues?: { path: string; code: string; received: string }[];
  // Diagnostic-only, set by http-client.ts and never read for a decision:
  /** Milliseconds from sending the request until it failed or its response headers arrived. */
  durationMs?: number;
  /** The timeout that bound this call (ms). */
  timeoutMs?: number;
  /** Retry-After from the response in whole seconds (0–86400); never waited on. */
  retryAfterSec?: number;
  /** A zvoove request/trace identifier that passed the strict identifier pattern. */
  traceId?: string;
};

const SAFE_MESSAGES: Record<ZvooveErrorCode, string> = {
  configuration_error: "Zvoove client is not configured",
  unauthorized: "Zvoove rejected the request as unauthorized",
  forbidden: "Zvoove rejected the request as forbidden",
  not_found: "Zvoove resource not found",
  rate_limited: "Zvoove rate-limited the request",
  timeout: "Zvoove request timed out",
  network_error: "Zvoove request failed at the network level",
  invalid_response: "Zvoove response failed validation",
  server_error: "Zvoove returned a server error",
  unexpected_status: "Zvoove returned an unexpected status code",
};

export function zvooveError(code: ZvooveErrorCode, status?: number): ZvooveError {
  return status === undefined ? { code } : { code, status };
}

/** A fixed, code-derived message — never built from response content. */
export function zvooveErrorMessage(error: ZvooveError): string {
  return SAFE_MESSAGES[error.code];
}

/**
 * Ticket T11's ambiguous-write classification (pre-commit review
 * correction — an earlier version of this function treated every
 * non-timeout/non-network_error code as a clean failure, which
 * incorrectly included `server_error`; corrected here).
 *
 * `timeout`/`network_error`: the request may never have reached Zvoove
 * at all, or reached it and the response was simply lost — genuinely
 * unknown either way.
 *
 * `server_error` (5xx): an HTTP response DID arrive, but a 5xx proves
 * nothing about whether the mutation itself committed before the server
 * failed while producing that response — a request can perfectly well
 * reach the database, commit, and then error during logging, response
 * serialization, or a downstream side effect. Without positive evidence
 * from the API contract that a 5xx guarantees no write occurred (no such
 * guarantee is documented), this must be treated exactly like a timeout.
 *
 * `unexpected_status`: an undocumented status this client doesn't
 * recognize as either a documented success or a documented failure —
 * by definition we have no basis to classify it as definitive, so it is
 * treated the same way.
 *
 * `unauthorized`/`forbidden`/`not_found`/`rate_limited`: definitive.
 * Every real REST API's auth, rate-limiting, and route-resolution
 * middleware conventionally runs BEFORE business logic/persistence —
 * these responses mean the request was rejected before ever reaching a
 * point where it could mutate anything. `configuration_error`: this
 * client never even attempted the request. `invalid_response` is never
 * actually returned by a write call in this codebase (zvoovePut/
 * zvoovePostJson/zvoovePostMultipart all treat an unparseable body on a
 * documented success status as success with null data, precisely
 * because the HTTP layer alone cannot prove the write failed) — it is
 * listed here as non-ambiguous only because GET's own use of it means
 * "the read itself failed," which is a different, non-write concern.
 *
 * Callers performing a write (candidate/employee document adapters)
 * must route every ambiguous case to reconciliation, never to an
 * automatic retry — a false positive (an unnecessary manual review) is
 * always preferable to a duplicate HR document.
 */
export function isAmbiguousZvooveError(error: ZvooveError): boolean {
  if (isDefinitiveRejection(error)) {
    return false;
  }
  return error.code === "timeout" || error.code === "network_error" || error.code === "server_error" || error.code === "unexpected_status";
}

/**
 * HTTP statuses that mean Zvoove looked at a write request and refused it
 * as invalid before processing it: 400 (validation), 413 (body too large),
 * 415 (unsupported media type), 422 (unprocessable). Like 401/403/404/429
 * above, these are produced by request validation that runs before any
 * persistence, so the write did not happen: a definitive rejection, not an
 * uncertain outcome. They keep the `unexpected_status` code (and carry
 * their numeric status) so already persisted rows and the closed code
 * vocabulary stay unchanged.
 *
 * Deliberately NOT included: every other unmapped status (402, 405, 408,
 * 409, 410, 3xx, ...) and every 5xx — for those no pre-persistence
 * guarantee exists, so they stay ambiguous and are never retried blindly.
 */
const DEFINITIVE_REJECTION_STATUSES: ReadonlySet<number> = new Set([400, 413, 415, 422]);

export function isDefinitiveRejection(error: ZvooveError): boolean {
  return error.code === "unexpected_status" && error.status !== undefined && DEFINITIVE_REJECTION_STATUSES.has(error.status);
}

/** Statuses whose ProblemDetails body is summarized for diagnosis (see http-client.ts). */
export function isDefinitiveRejectionStatus(status: number): boolean {
  return DEFINITIVE_REJECTION_STATUSES.has(status);
}
