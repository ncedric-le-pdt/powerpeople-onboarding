/**
 * Office and Lohn are two separate portals with separate accounts and
 * separate authorization (office_users vs lohn_users), but they run on
 * the same origin. Supabase's SSR client keeps its session in a cookie
 * whose default name is derived from the project alone, so without a
 * per-portal name both portals would read and write the very same cookie:
 * signing in to one silently replaces the other's session.
 *
 * Each portal therefore gets its own session cookie (the SDK also appends
 * ".0", ".1", ... when a session is chunked). Names are fixed and
 * non-secret; they carry no authorization on their own — every protected
 * request is still checked against office_users / lohn_users.
 */
export type AuthPortal = "office" | "lohn";

export const PORTAL_SESSION_COOKIE_NAMES: Record<AuthPortal, string> = {
  office: "sb-office-auth-token",
  lohn: "sb-lohn-auth-token",
};

/** The `cookieOptions` to hand to createServerClient for a portal. */
export function portalCookieOptions(portal: AuthPortal): { name: string } {
  return { name: PORTAL_SESSION_COOKIE_NAMES[portal] };
}

/**
 * Which portal a request path belongs to, or null for everything else.
 * Segment-exact: "/office" and "/office/..." match, "/officefoo" does not.
 */
export function portalForPathname(pathname: string): AuthPortal | null {
  for (const portal of ["office", "lohn"] as const) {
    if (pathname === `/${portal}` || pathname.startsWith(`/${portal}/`)) {
      return portal;
    }
  }
  return null;
}
