import "server-only";
import { getZvooveConfig } from "./config";
import { type ZvooveError, zvooveError } from "./errors";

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

  const statusError = mapStatusToError(response.status);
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

function mapStatusToError(status: number): ZvooveError | null {
  if (status === 200) return null;
  if (status === 401) return zvooveError("unauthorized", status);
  if (status === 403) return zvooveError("forbidden", status);
  if (status === 404) return zvooveError("not_found", status);
  if (status === 429) return zvooveError("rate_limited", status);
  if (status >= 500) return zvooveError("server_error", status);
  return zvooveError("unexpected_status", status);
}
