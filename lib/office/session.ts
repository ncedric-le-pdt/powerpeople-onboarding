import "server-only";
import { cache } from "react";
import { isAuthSessionMissingError } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { checkOfficeAuthorization } from "@/lib/office/authorization";

export type VerifyOfficeSessionResult =
  | { valid: true; userId: string; email: string; fullName: string }
  | { valid: false };

/**
 * Authoritative, request-scoped Office session/authorization check.
 * Used by the protected dashboard layout, by /office/login's guest-only
 * redirect, and by any page that needs to re-verify — wrapped in React's
 * cache() so a single request never triggers more than one round of
 * Supabase calls no matter how many places call this.
 *
 * Distinguishes three outcomes that must never be conflated:
 *  - unauthenticated (no session): expected, returns { valid: false }
 *  - unauthorized (valid session, no office_users row): expected,
 *    returns { valid: false } — same shape as unauthenticated, since
 *    neither should be distinguishable to the caller
 *  - infrastructure failure (Auth service error, office_users query
 *    error): NOT returned as { valid: false } — thrown, so it surfaces
 *    via app/office/error.tsx instead of silently rendering as a denial
 *
 * getUser() (not getSession()) is used deliberately: it validates the
 * session against the Auth server rather than trusting a possibly-stale
 * JWT, which is the correct call for an authorization decision (as
 * opposed to proxy.ts's own optimistic getUser() call, which exists only
 * to refresh cookies and redirect early).
 */
export const verifyOfficeSession = cache(async (): Promise<VerifyOfficeSessionResult> => {
  const supabase = await createClient();

  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error && !isAuthSessionMissingError(error)) {
    console.error("Supabase auth.getUser() failed, code:", error.code);
    throw new Error("Office session check failed");
  }

  if (!user) {
    return { valid: false };
  }

  const authz = await checkOfficeAuthorization(supabase, user.id);
  if (authz.status === "unauthorized") {
    return { valid: false };
  }

  if (!user.email) {
    // Office authentication is email/password only (lib/office/auth.ts's
    // signInWithPassword) — an authenticated, authorized Supabase user
    // with no email is not a reachable state through that flow. Treat it
    // as an infrastructure failure (throw, surfacing via
    // app/office/error.tsx) rather than silently returning an empty
    // string, which would misrepresent a genuinely unexpected account
    // shape as a normal session.
    console.error("Office session has no email for an authorized user, id:", user.id);
    throw new Error("Office session missing expected email");
  }

  return {
    valid: true,
    userId: user.id,
    email: user.email,
    fullName: authz.fullName,
  };
});
