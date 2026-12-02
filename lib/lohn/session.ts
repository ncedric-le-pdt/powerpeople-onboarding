import "server-only";
import { cache } from "react";
import { isAuthSessionMissingError } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { checkLohnAuthorization } from "@/lib/lohn/authorization";
import type { Branch } from "@/lib/data/branches";

export type VerifyLohnSessionResult =
  | { valid: true; userId: string; email: string; fullName: string; branch: Branch }
  | { valid: false };

/**
 * Authoritative, request-scoped Lohn session/authorization check — the
 * Lohn counterpart of lib/office/session.ts's verifyOfficeSession().
 * Used by the protected /lohn layout, by /lohn/login's guest-only
 * redirect and by every Lohn Server Action (each action is its own
 * endpoint and must not trust the layout gate alone).
 *
 * Unauthenticated and unauthorized (no lohn_users row — including a
 * perfectly valid Office user) both return { valid: false }; an
 * infrastructure failure throws so it surfaces via app/lohn/error.tsx
 * rather than rendering as a denial. The identity is the account the
 * Auth server returns for the session's access token; the branch comes
 * from a fresh lohn_users read. Neither is taken from the cookie, which
 * the browser can edit.
 */
export const verifyLohnSession = cache(async (): Promise<VerifyLohnSessionResult> => {
  const supabase = await createClient("lohn");

  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error && !isAuthSessionMissingError(error)) {
    console.error("Supabase auth.getUser() failed, code:", error.code);
    throw new Error("Lohn session check failed");
  }

  if (!user) {
    return { valid: false };
  }

  // The cookie carries its own copy of the user object, which the Auth server never signs. A copy naming another
  // account than the access token belongs to has been altered: the whole session is refused. The copy is only
  // compared, never used. Neither id is logged.
  const {
    data: { session },
    error: sessionError,
  } = await supabase.auth.getSession();
  if (sessionError) {
    console.error("Supabase stored session read failed, code:", sessionError.code);
    throw new Error("Lohn session check failed");
  }
  if (session?.user.id !== user.id) {
    console.warn("Lohn session rejected: stored user does not match the access token");
    return { valid: false };
  }

  const authz = await checkLohnAuthorization(supabase, user.id);
  if (authz.status === "unauthorized") {
    return { valid: false };
  }

  if (!user.email) {
    console.error("Lohn session has no email for an authorized user, id:", user.id);
    throw new Error("Lohn session missing expected email");
  }

  return {
    valid: true,
    userId: user.id,
    email: user.email,
    fullName: authz.fullName,
    branch: authz.branch,
  };
});

export type ResolveLohnUserResult = { valid: true; userId: string } | { valid: false };

/**
 * User-id resolution for Server Component pages. Each page must gate itself: the layout's redirect does not stop
 * a page from rendering. This is verifyLohnSession() reduced to the id, so pages, actions and routes share one
 * authorization decision; cache() lets the layout and the page of one request share one round trip. Never derive
 * an id from the stored session.
 */
export async function resolveLohnUser(): Promise<ResolveLohnUserResult> {
  const session = await verifyLohnSession();
  return session.valid ? { valid: true, userId: session.userId } : { valid: false };
}
