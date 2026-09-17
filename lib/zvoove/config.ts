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
