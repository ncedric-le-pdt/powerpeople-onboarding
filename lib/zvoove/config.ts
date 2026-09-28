import "server-only";

// The OpenAPI spec's only documented server (Temp Staffing Germany,
// "Production environment"). Not env-configurable — no sandbox/staging
// Zvoove environment has been confirmed to exist, so there is nothing
// safe to fall back to; adding one later is a deliberate, reviewed
// change, not a silently-available override.
const ZVOOVE_BASE_URL = "https://api.zvoove.cloud";

export type ZvooveConfig = {
  apiKey: string;
  baseUrl: string;
};

/**
 * Lazy, server-only Zvoove config — never read at module load, only
 * when a caller actually makes a request, mirroring
 * getResendClient()/createAdminClient()'s exact lazy-validation shape
 * (lib/email/client.ts, lib/supabase/admin.ts) so a build or a request
 * path that never touches Zvoove can't fail merely because
 * ZVOOVE_API_KEY isn't set.
 *
 * ZVOOVE_API_KEY is a zvoove Hub "reference key" (bearer token),
 * already scoped to a single customer/mandant — see http-client.ts for
 * why this means no X-MANDANT-ID header is sent.
 */
export function getZvooveConfig(): ZvooveConfig {
  const apiKey = process.env.ZVOOVE_API_KEY;

  if (!apiKey) {
    throw new Error("Missing required environment variable: ZVOOVE_API_KEY");
  }

  return { apiKey, baseUrl: ZVOOVE_BASE_URL };
}

// Conservative shape for a Zvoove operator identifier (e.g. the tenant's
// system user "SYS"). Not a secret, but still never logged by callers.
const CONTACT_OPERATOR_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * The Zvoove operator recorded as the author of every candidate Kontakt
 * PowerPeople creates (`contactOperatorId` on
 * POST /temp-staffing-de/v2/candidates/{id}/contacts). The published
 * contract marks the field optional, but the live API rejects a create
 * without it (HTTP 400, "Validation error" on ContactOperatorId).
 *
 * Deliberately a separate, non-throwing getter rather than part of
 * getZvooveConfig(): only Kontakt creation needs it, so a missing or
 * malformed value must never break any other Zvoove call. Returns null
 * when unset or not a plausible operator id — the caller fails closed
 * without sending the create. No default: the value is a per-tenant
 * decision (production: "SYS"), never guessed.
 */
export function getZvooveContactOperatorId(): string | null {
  const value = process.env.ZVOOVE_CONTACT_OPERATOR_ID?.trim();
  return value && CONTACT_OPERATOR_ID_PATTERN.test(value) ? value : null;
}
