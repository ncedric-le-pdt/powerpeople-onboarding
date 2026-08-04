import "server-only";

const RECOVERY_ROUTE_PREFIX = "/onboarding/recover";

/**
 * Builds the one-time magic-link URL for a raw (unhashed) recovery
 * token. The route itself (app/onboarding/recover/[token]/page.tsx)
 * does not exist yet — this only fixes the URL contract the future
 * consumption route must match.
 *
 * A path segment, not a query parameter: less likely to be echoed into
 * a third-party click-tracking rewrite or a generic query-string logger
 * than a query string would be, and it lets the eventual consumption
 * page issue a real HTTP redirect before the token has appeared in the
 * address bar for more than the first navigation.
 *
 * Never logs the raw token, never includes applicant id or email, never
 * persists its return value — this is a pure function called fresh by
 * whoever needs the URL right before sending it.
 */
export function buildApplicantRecoveryUrl(rawRecoveryToken: string): string {
  if (!rawRecoveryToken) {
    throw new Error("Missing required recovery token");
  }

  const baseUrl = process.env.NEXT_PUBLIC_APP_URL;
  if (!baseUrl) {
    throw new Error("Missing required environment variable: NEXT_PUBLIC_APP_URL");
  }

  const normalizedBaseUrl = baseUrl.replace(/\/+$/, "");
  const encodedToken = encodeURIComponent(rawRecoveryToken);

  return `${normalizedBaseUrl}${RECOVERY_ROUTE_PREFIX}/${encodedToken}`;
}
