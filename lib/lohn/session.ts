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
 * rather than rendering as a denial. The branch always comes from a
 * fresh lohn_users read, never from the JWT or the browser.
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
 * Lightweight user-id resolution for Server Component pages — the Lohn
 * counterpart of resolveOfficeBranch() (see its comment for why a page
 * must not call getUser() a second time next to the layout's own
 * verifyLohnSession()). It uses getSession() (local JWT verification
 * only) and is never the authorization gate: the layout decides who
 * reaches a page, and every lohn_* RPC independently resolves the
 * caller's branch from lohn_users by this id and fails closed (42501) for
 * anyone who is not a Lohn user.
 */
export const resolveLohnUser = cache(async (): Promise<ResolveLohnUserResult> => {
  const supabase = await createClient("lohn");

  const {
    data: { session },
    error,
  } = await supabase.auth.getSession();

  if (error) {
    console.error("Supabase auth.getSession() failed, code:", error.code);
    throw new Error("Lohn user resolution failed");
  }

  if (!session) {
    return { valid: false };
  }

  return { valid: true, userId: session.user.id };
});
