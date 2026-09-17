// Closed error model for every Zvoove call. Deliberately carries only a
// code and (where applicable) the HTTP status — never a response body,
// header value, or API key, so it's always safe to log or return as-is.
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

export type ZvooveError = {
  code: ZvooveErrorCode;
  status?: number;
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
