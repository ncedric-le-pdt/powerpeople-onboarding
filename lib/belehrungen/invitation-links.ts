import "server-only";

const ROUTE_PREFIX = "/belehrungen/start";

/**
 * The invitation link: the opaque token only — no applicant id, name,
 * email, Personalnummer or branch. A path segment (not a query string) so
 * it is less likely to be echoed by generic query-string loggers.
 */
export function buildBelehrungInvitationUrl(rawToken: string): string {
  if (!rawToken) throw new Error("Missing required invitation token");
  const baseUrl = process.env.NEXT_PUBLIC_APP_URL;
  if (!baseUrl) throw new Error("Missing required environment variable: NEXT_PUBLIC_APP_URL");
  return `${baseUrl.replace(/\/+$/, "")}${ROUTE_PREFIX}/${encodeURIComponent(rawToken)}`;
}

/** Test-mode link: points at the placeholder route but is not a token, so it can never validate. */
export function buildBelehrungPreviewUrl(): string {
  const baseUrl = process.env.NEXT_PUBLIC_APP_URL ?? "";
  return `${baseUrl.replace(/\/+$/, "")}${ROUTE_PREFIX}/VORSCHAU-NICHT-GUELTIG`;
}
