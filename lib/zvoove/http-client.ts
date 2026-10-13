import "server-only";
import { getZvooveConfig } from "./config";
import { type ZvooveError, zvooveError, isDefinitiveRejectionStatus } from "./errors";
import { transferTimeoutMs } from "./transfer-timeout";
import { summarizeProblemDetails, type ZvooveProblemSummary } from "./problem-details";

// Conservative fixed timeout for a synchronous server-to-server GET.
// No existing timeout/AbortController convention exists elsewhere in
// this repository to follow, so this is a deliberate choice: long
// enough to tolerate ordinary network/API latency, short enough that a
// caller (an Office server action today, a future import job) never
// hangs indefinitely on a stalled connection. T2 does not retry —
// callers decide whether/how to retry a timeout.
const REQUEST_TIMEOUT_MS = 10_000;

export type ZvooveGetResult<T> = { success: true; data: T } | { success: false; error: ZvooveError };

/**
 * The only Zvoove HTTP operation T2 exposes: a GET against one path,
 * returning parsed-but-unvalidated JSON. Deliberately not a generic
 * "call any method" function — GET is the only verb T2's candidate/
 * employee read layer needs, and a narrower surface makes an accidental
 * write from a future caller harder, not easier.
 *
 * Authorization uses `Bearer ${ZVOOVE_API_KEY}` only. The OpenAPI spec
 * defines two security schemes: `OAuth2` (client-credentials — its own
 * description says it "need[s] to send an additional X-MANDANT-ID
 * header") and `reference_key` (a bearer token "used by TSA partners to
 * develop solutions against an individual customer," issued and
 * revocable via the zvoove Hub). ZVOOVE_API_KEY is a reference key
 * already scoped to one customer/mandant (Hub Mannheim) — it is not the
 * OAuth2 client-credentials flow, so no X-MANDANT-ID header is sent;
 * doing so was last ticket's confirmed-incorrect setup.
 *
 * Never logs anything itself — the API key, the Authorization header,
 * the request path (which embeds a candidate/employee identifier), and
 * any response body are never surfaced in the returned result either.
 * A candidate 404 in particular is routine, expected control flow (the
 * resource resolver deliberately triggers one on every Bewerber→
 * Mitarbeiter fallback check) and must never be logged as an error by
 * this layer — whichever higher-level orchestration calls this decides
 * which of the returned error codes are actually worth logging.
 */
export async function zvooveGet(path: string): Promise<ZvooveGetResult<unknown>> {
  let config;
  try {
    config = getZvooveConfig();
  } catch {
    return { success: false, error: zvooveError("configuration_error") };
  }

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}${path}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
  } catch (err) {
    const error = err instanceof Error && err.name === "AbortError" ? zvooveError("timeout") : zvooveError("network_error");
    return { success: false, error };
  } finally {
    clearTimeout(timeoutHandle);
  }

  const statusError = mapGetStatusToError(response.status);
  if (statusError) {
    return { success: false, error: statusError };
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return { success: false, error: zvooveError("invalid_response", response.status) };
  }

  return { success: true, data };
}

/**
 * The write counterpart to zvooveGet (Ticket T9.2) — same timeout,
 * same auth, same never-log-anything discipline. Callers are
 * responsible for constructing `body` from an already-validated request
 * object (see lib/zvoove/outbound/) — this function never spreads,
 * mutates, or inspects the body's shape.
 *
 * Success status is PUT-specific, not GET's: the OpenAPI contract
 * documents candidate PUT (`/v5/candidates/{id}`) as returning 204 No
 * Content on success and employee PUT (`/v3/employees/{id}`) as
 * returning 200 — both are accepted as success here. A 204 body is
 * never read (`.json()` is never called on it) since a 204 response has
 * no body to parse by definition.
 */
export async function zvoovePut(path: string, body: unknown): Promise<ZvooveGetResult<unknown>> {
  let config;
  try {
    config = getZvooveConfig();
  } catch {
    return { success: false, error: zvooveError("configuration_error") };
  }

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}${path}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    const error = err instanceof Error && err.name === "AbortError" ? zvooveError("timeout") : zvooveError("network_error");
    return { success: false, error };
  } finally {
    clearTimeout(timeoutHandle);
  }

  const statusError = mapPutStatusToError(response.status);
  if (statusError) {
    return { success: false, error: statusError };
  }

  // 204 No Content has no body by definition — never call .json() on it.
  if (response.status === 204) {
    return { success: true, data: null };
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    // A successful PUT with no/invalid JSON body is not itself an
    // error — treat it as success with no data rather than a parse
    // failure.
    return { success: true, data: null };
  }

  return { success: true, data };
}

/**
 * The write counterpart to zvoovePut for a POST that expects a JSON
 * response (Ticket T11.1 candidate Kontakt creation, POST
 * /temp-staffing-de/v2/candidates/{id}/contacts — the current documented
 * contract; the deprecated v1 batch endpoint this replaced documented
 * only 201) — same timeout, auth, and never-log discipline. Distinct from
 * zvoovePut only in HTTP verb; this client accepts every documented POST
 * success status across the endpoints it calls (200/201/204), matching
 * mapPostStatusToError's own "no per-endpoint dispatch, only per-verb"
 * design rather than special-casing any one endpoint's exact status.
 */
export async function zvoovePostJson(path: string, body: unknown): Promise<ZvooveGetResult<unknown>> {
  let config;
  try {
    config = getZvooveConfig();
  } catch {
    return { success: false, error: zvooveError("configuration_error") };
  }

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    const error = err instanceof Error && err.name === "AbortError" ? zvooveError("timeout") : zvooveError("network_error");
    return { success: false, error };
  } finally {
    clearTimeout(timeoutHandle);
  }

  const statusError = mapPostStatusToError(response.status);
  if (statusError) {
    return { success: false, error: await withProblemSummary(statusError, response) };
  }

  if (response.status === 204) {
    return { success: true, data: null };
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return { success: true, data: null };
  }

  return { success: true, data };
}

export type ZvooveMultipartFile = {
  buffer: Buffer;
  filename: string;
  mimeType: string;
};

/**
 * Multipart/form-data POST (Ticket T11 candidate Kontakt file upload /
 * employee direct file upload) — the one HTTP shape neither zvoovePut nor
 * zvoovePostJson can express. `fields` are sent as plain form fields
 * (string values only, undefined entries omitted); `file` is sent under
 * `fileFieldName` (the exact multipart field name the target endpoint
 * documents — "File" for both candidate and employee upload endpoints).
 * Content-Type (including the multipart boundary) is left for `fetch`'s
 * own FormData handling to set — never set manually here.
 *
 * Same timeout/auth/never-log discipline as every other function in this
 * file. The caller (a document-export adapter) is responsible for
 * classifying the returned error: `timeout`/`network_error` mean the
 * outcome is genuinely unknown (see lib/zvoove/outbound/ambiguous-write.ts)
 * and must never be treated as a clean, safely-retryable failure.
 */
export async function zvoovePostMultipart(
  path: string,
  fields: Record<string, string | undefined>,
  file: ZvooveMultipartFile,
  fileFieldName: string,
): Promise<ZvooveGetResult<unknown>> {
  let config;
  try {
    config = getZvooveConfig();
  } catch {
    return { success: false, error: zvooveError("configuration_error") };
  }

  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) {
      form.append(key, value);
    }
  }
  form.append(fileFieldName, new Blob([new Uint8Array(file.buffer)], { type: file.mimeType }), file.filename);

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), transferTimeoutMs(file.buffer.length));

  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        Accept: "application/json",
      },
      body: form,
      signal: controller.signal,
    });
  } catch (err) {
    const error = err instanceof Error && err.name === "AbortError" ? zvooveError("timeout") : zvooveError("network_error");
    return { success: false, error };
  } finally {
    clearTimeout(timeoutHandle);
  }

  const statusError = mapPostStatusToError(response.status);
  if (statusError) {
    return { success: false, error: await withProblemSummary(statusError, response) };
  }

  if (response.status === 204) {
    return { success: true, data: null };
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return { success: true, data: null };
  }

  return { success: true, data };
}

// Diagnostic-only bounds for reading a rejected write's ProblemDetails
// body. The request's own timeout is already cleared once fetch()
// resolves, so the body read needs a timer of its own.
const PROBLEM_BODY_MAX_BYTES = 16 * 1024;
const PROBLEM_BODY_READ_TIMEOUT_MS = 2_000;

/**
 * Best-effort diagnostic enrichment for a rejected POST (candidate
 * Kontakt create / file upload investigation): only for a definitive
 * rejection status (400, 413, 415, 422) with a
 * JSON/problem+json Content-Type, attaches a sanitized, whitelisted
 * summary (problem-details.ts) of the documented ProblemDetails body.
 *
 * Never changes the error's code or status, never throws, never logs,
 * and never returns any part of the raw body — any read/parse failure,
 * timeout, oversized body, or non-JSON response simply yields the
 * original error unchanged (i.e. `problem` absent).
 */
async function withProblemSummary(error: ZvooveError, response: Response): Promise<ZvooveError> {
  if (!isDefinitiveRejectionStatus(response.status)) {
    return error;
  }
  const problem = await readProblemSummary(response);
  return problem ? { ...error, problem } : error;
}

async function readProblemSummary(response: Response): Promise<ZvooveProblemSummary | undefined> {
  try {
    const contentType = response.headers?.get("content-type") ?? "";
    if (!/json/i.test(contentType)) {
      return undefined;
    }
    const text = await readBoundedText(response);
    return text === null ? undefined : summarizeProblemDetails(JSON.parse(text));
  } catch {
    return undefined;
  }
}

async function readBoundedText(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) {
    return null;
  }

  const read = (async (): Promise<string | null> => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > PROBLEM_BODY_MAX_BYTES) return null;
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  })();
  // If the timeout wins, the abandoned read may still reject once the
  // reader is cancelled — never let that surface as an unhandled rejection.
  read.catch(() => {});

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timeoutHandle = setTimeout(() => resolve(null), PROBLEM_BODY_READ_TIMEOUT_MS);
  });

  try {
    return await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timeoutHandle);
    reader.cancel().catch(() => {});
  }
}

/**
 * Raw-bytes GET (Ticket T11 document-content read-back for checksum
 * verification) — the OpenAPI contract documents this response as binary
 * regardless of its declared content type, so `.json()` is never called;
 * the body is always read as an ArrayBuffer and returned as a Buffer.
 */
export async function zvooveGetBinary(
  path: string,
  options: { timeoutMs?: number } = {},
): Promise<{ success: true; data: Buffer } | { success: false; error: ZvooveError }> {
  let config;
  try {
    config = getZvooveConfig();
  } catch {
    return { success: false, error: zvooveError("configuration_error") };
  }

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), options.timeoutMs ?? REQUEST_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}${path}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        Accept: "application/octet-stream",
      },
      signal: controller.signal,
    });
  } catch (err) {
    const error = err instanceof Error && err.name === "AbortError" ? zvooveError("timeout") : zvooveError("network_error");
    return { success: false, error };
  } finally {
    clearTimeout(timeoutHandle);
  }

  const statusError = mapGetStatusToError(response.status);
  if (statusError) {
    return { success: false, error: statusError };
  }

  try {
    const arrayBuffer = await response.arrayBuffer();
    return { success: true, data: Buffer.from(arrayBuffer) };
  } catch {
    return { success: false, error: zvooveError("invalid_response", response.status) };
  }
}

// Error statuses shared by every Zvoove operation, verb-independent.
// Success is verb-specific and handled separately by each caller below.
function mapKnownErrorStatus(status: number): ZvooveError | null {
  if (status === 401) return zvooveError("unauthorized", status);
  if (status === 403) return zvooveError("forbidden", status);
  if (status === 404) return zvooveError("not_found", status);
  if (status === 429) return zvooveError("rate_limited", status);
  if (status >= 500) return zvooveError("server_error", status);
  return null;
}

function mapGetStatusToError(status: number): ZvooveError | null {
  if (status === 200) return null;
  return mapKnownErrorStatus(status) ?? zvooveError("unexpected_status", status);
}

// PUT's documented success status differs by endpoint (204 for
// candidate, 200 for employee) — both are accepted here since this
// client has no per-endpoint dispatch, only per-verb.
function mapPutStatusToError(status: number): ZvooveError | null {
  if (status === 200 || status === 204) return null;
  return mapKnownErrorStatus(status) ?? zvooveError("unexpected_status", status);
}

// Every documented POST success status across the endpoints this client
// calls (200/201 Kontakt create and file upload, 204 accepted for
// consistency with PUT) is accepted here, for the same "no per-endpoint
// dispatch, only per-verb" reason as mapPutStatusToError above.
function mapPostStatusToError(status: number): ZvooveError | null {
  if (status === 200 || status === 201 || status === 204) return null;
  return mapKnownErrorStatus(status) ?? zvooveError("unexpected_status", status);
}
