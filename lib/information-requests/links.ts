import "server-only";

const ROUTE_PREFIX = "/rueckfrage";

/**
 * The response link: the opaque token only — no applicant id, name, email
 * or request id. A path segment (not a query string) so it is less likely
 * to be echoed by generic query-string loggers.
 */
export function buildInformationRequestUrl(rawToken: string): string {
  if (!rawToken) throw new Error("Missing required response token");
  const baseUrl = process.env.NEXT_PUBLIC_APP_URL;
  if (!baseUrl) throw new Error("Missing required environment variable: NEXT_PUBLIC_APP_URL");
  return `${baseUrl.replace(/\/+$/, "")}${ROUTE_PREFIX}/${encodeURIComponent(rawToken)}`;
}
