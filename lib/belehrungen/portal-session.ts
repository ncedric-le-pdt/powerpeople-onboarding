import "server-only";
import { createHash, randomBytes } from "crypto";
import { cookies } from "next/headers";

export const PORTAL_SESSION_COOKIE = "pp_belehrungen_session";
/** Upper bound of one session. The database also caps it at the invitation link's own expiry. */
export const PORTAL_SESSION_TTL_SECONDS = 12 * 60 * 60;

/** Opaque, unguessable session id. Only its hash is stored. */
export function generatePortalSessionId(): string {
  return randomBytes(32).toString("base64url");
}

export function hashPortalSessionId(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex");
}

export function portalCookieSecure(): boolean {
  return (process.env.NEXT_PUBLIC_APP_URL ?? "").startsWith("https://");
}

/** The hash of the caller's session cookie, or null when there is none. Never the raw value. */
export async function readPortalSessionHash(): Promise<string | null> {
  const value = (await cookies()).get(PORTAL_SESSION_COOKIE)?.value;
  if (!value || value.length < 20 || value.length > 100) return null;
  return hashPortalSessionId(value);
}
