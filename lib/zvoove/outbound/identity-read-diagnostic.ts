import type { ZvooveError, ZvooveErrorCode, ZvooveResponseFailure } from "../errors";
import { failureFields } from "../failure-fields";

// Diagnostics for a failed zvoove identity read (the GET that precedes every
// export and recovery). The resolver reduces any such failure to the single
// code `zvoove_read_failed`; this module keeps WHY, so a future occurrence
// can be told apart in the journal. It changes no outcome: the resolver's
// return value is untouched, the diagnostic travels in a side table keyed by
// that very result object and is logged once, by the caller, together with
// the export-attempt id.
//
// Allowlist only. Everything logged is built field by field below from
// closed vocabularies or validated primitives — never a raw error object,
// message, URL, identifier, response body or Zod issue.

export type IdentityReadOperation = "candidate_get" | "employee_get";
export type IdentityReadStage = "primary" | "fallback";

export type IdentityReadDiagnostic = {
  operation: IdentityReadOperation;
  stage: IdentityReadStage;
  code: ZvooveErrorCode | "unknown";
  httpStatus: number | null;
  timedOut: boolean;
  networkError: boolean;
  responseFailure: ZvooveResponseFailure | null;
  // Additive diagnostics (null when the failure carries none): how long the
  // GET ran, the timeout that bound it, a Retry-After in seconds (never
  // waited on) and a validated zvoove request/trace identifier.
  durationMs: number | null;
  timeoutMs: number | null;
  retryAfterSec: number | null;
  traceId: string | null;
};

// Exhaustive by construction: a new ZvooveErrorCode fails the type check here.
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

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Runs inside the resolver's decision path, so it must never throw: any
 * unexpected failure while reading the error yields a minimal diagnostic
 * (code "unknown") instead, and the resolver's outcome is unaffected.
 */
export function buildIdentityReadDiagnostic(
  operation: IdentityReadOperation,
  stage: IdentityReadStage,
  error: ZvooveError,
): IdentityReadDiagnostic {
  try {
    const code: ZvooveErrorCode | "unknown" = Object.hasOwn(KNOWN_CODES, error.code) ? error.code : "unknown";
    const status = error.status;
    const extra = failureFields(error);
    // zvooveGet reports an unparseable body as `invalid_response` without a
    // marker (it is the only way that code arises there); the schema check in
    // full-fetch.ts marks its own failures explicitly.
    const responseFailure: ZvooveResponseFailure | null =
      code === "invalid_response" ? (error.responseFailure === "schema_validation_failed" ? "schema_validation_failed" : "invalid_json") : null;

    return {
      operation,
      stage,
      code,
      httpStatus: typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
      timedOut: code === "timeout",
      networkError: code === "network_error",
      responseFailure,
      durationMs: extra.durationMs ?? null,
      timeoutMs: extra.timeoutMs ?? null,
      retryAfterSec: extra.retryAfterSec ?? null,
      traceId: extra.traceId ?? null,
    };
  } catch {
    return {
      operation,
      stage,
      code: "unknown",
      httpStatus: null,
      timedOut: false,
      networkError: false,
      responseFailure: null,
      durationMs: null,
      timeoutMs: null,
      retryAfterSec: null,
      traceId: null,
    };
  }
}

const pending = new WeakMap<object, IdentityReadDiagnostic>();

/** Called by the resolver for a failure result it returns. */
export function registerIdentityReadFailure(result: object, diagnostic: IdentityReadDiagnostic): void {
  pending.set(result, diagnostic);
}

/**
 * Called by the caller that owns the export attempt, right after
 * `!identity.resolved`. A no-op for any result without a registered
 * diagnostic (other failure kinds, successes), and at most one event per
 * result. Never throws.
 */
export function logIdentityReadFailure(identity: object, attemptId?: string | null): void {
  try {
    const diagnostic = pending.get(identity);
    if (!diagnostic) {
      return;
    }
    pending.delete(identity);
    console.error("zvoove_identity_read_failed", {
      operation: diagnostic.operation,
      stage: diagnostic.stage,
      code: diagnostic.code,
      httpStatus: diagnostic.httpStatus,
      timedOut: diagnostic.timedOut,
      networkError: diagnostic.networkError,
      responseFailure: diagnostic.responseFailure,
      durationMs: diagnostic.durationMs,
      timeoutMs: diagnostic.timeoutMs,
      retryAfterSec: diagnostic.retryAfterSec,
      traceId: diagnostic.traceId,
      correlationId: typeof attemptId === "string" && UUID_PATTERN.test(attemptId) ? attemptId : null,
    });
  } catch {
    // Diagnostics must never affect an export.
  }
}
