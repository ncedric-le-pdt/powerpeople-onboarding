import "server-only";
import { cache } from "react";
import { isAuthSessionMissingError } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { checkOfficeAuthorization } from "@/lib/office/authorization";
import { readAdminBranchCookie } from "@/lib/office/admin-branch-cookie";
import { resolveOfficeBranchContext, type OfficeRole } from "@/lib/office/branch-context";
import type { Branch } from "@/lib/data/branches";

export type VerifyOfficeIdentityResult =
  | { valid: true; userId: string; email: string; fullName: string; role: OfficeRole; assignedBranch: Branch | null }
  | { valid: false };

export type VerifyOfficeSessionResult =
  | { valid: true; userId: string; email: string; fullName: string; role: OfficeRole; branch: Branch }
  /** `branch_required`: a signed-in Administrator who has not selected a branch. Nothing may be read or changed. */
  | { valid: false; reason?: "branch_required" };

async function effectiveBranch(userId: string, role: OfficeRole, assignedBranch: Branch | null) {
  return resolveOfficeBranchContext({
    userId,
    role,
    assignedBranch,
    // Browser-controlled, and only ever consulted for an Administrator.
    selectionCookie: role === "admin" ? await readAdminBranchCookie() : undefined,
  });
}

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
export const verifyOfficeIdentity = cache(async (): Promise<VerifyOfficeIdentityResult> => {
  const supabase = await createClient("office");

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
    role: authz.role,
    assignedBranch: authz.branch,
  };
});

/**
 * The gate every protected Office layout, action and route handler uses: the
 * verified identity plus the one branch this request works in. For an Office
 * user that is the assigned branch; for an Administrator the validated
 * selection. Resolved once per request, so a concurrent switch cannot change
 * the branch halfway through.
 */
export const verifyOfficeSession = cache(async (): Promise<VerifyOfficeSessionResult> => {
  const identity = await verifyOfficeIdentity();
  if (!identity.valid) {
    return { valid: false };
  }

  const context = await effectiveBranch(identity.userId, identity.role, identity.assignedBranch);
  if (context.status === "branch_required") {
    return { valid: false, reason: "branch_required" };
  }
  if (context.status !== "ok") {
    return { valid: false };
  }

  return {
    valid: true,
    userId: identity.userId,
    email: identity.email,
    fullName: identity.fullName,
    role: identity.role,
    branch: context.branch,
  };
});

export type ResolveOfficeBranchResult =
  | { valid: true; branch: Branch; userId: string; role: OfficeRole }
  | { valid: false };

/**
 * Lightweight branch resolution for pages that need only `branch` to
 * scope their own reads — never the sole authorization gate. The
 * protected (dashboard) layout's own verifyOfficeSession() call is what
 * actually decides whether a request reaches any page under /office at
 * all; this function exists only so a page can additionally learn the
 * already-authorized user's branch without repeating that same
 * decision.
 *
 * Deliberately uses getSession() (local JWT verification only), never
 * getUser() (which round-trips to the Auth server and, via @supabase/ssr's
 * cookie-sync handler, can attempt to rewrite the session cookie as part
 * of that round trip). A Server Component is not a Server Action or
 * Route Handler and per Next.js's own rules cannot set cookies during
 * render — calling getUser() a second time here (once already made by
 * the layout for the very same request) reproduced a reliably
 * reproducible bug: a client-triggered router.refresh() targeting only
 * this page's segment (a "refetch" action, confirmed via the
 * next-router-state-tree header) still receives the correct, fully
 * updated RSC payload from the server (verified directly: the response
 * body contains the freshly mutated data), but the browser never
 * applies it to the visible DOM — a production-build-only failure,
 * reproduced identically with both the Turbopack and the webpack
 * production builds, never in `next dev`, and never when this
 * second-getUser()-call is removed. getSession() has no such side
 * effect and eliminates it.
 *
 * This is not a weaker authorization check for the property this
 * function exists to serve: neither role nor branch is taken from the
 * JWT (Supabase Auth's session tokens don't carry them). Both come from a
 * fresh read of `office_users` via checkOfficeAuthorization()'s own
 * database query, identical to what verifyOfficeSession() does, so
 * deactivating an account takes effect on the next request. An
 * Administrator's branch is the validated selection. getSession() vs getUser() only changes
 * whether *server-side session revocation since the last full
 * navigation* is caught immediately — a narrow window already bounded
 * by the layout's own getUser() check on every full page load, and
 * unrelated to the branch-scoping property every office_* RPC
 * independently re-enforces at the database level regardless of what
 * this function returns.
 */
export const resolveOfficeBranch = cache(async (): Promise<ResolveOfficeBranchResult> => {
  const supabase = await createClient("office");

  const {
    data: { session },
    error,
  } = await supabase.auth.getSession();

  if (error) {
    console.error("Supabase auth.getSession() failed, code:", error.code);
    throw new Error("Office branch resolution failed");
  }

  if (!session) {
    return { valid: false };
  }

  const authz = await checkOfficeAuthorization(supabase, session.user.id);
  if (authz.status === "unauthorized") {
    return { valid: false };
  }

  const context = await effectiveBranch(authz.userId, authz.role, authz.branch);
  if (context.status !== "ok") {
    return { valid: false };
  }

  return { valid: true, branch: context.branch, userId: authz.userId, role: authz.role };
});
