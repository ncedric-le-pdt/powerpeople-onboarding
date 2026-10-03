import "server-only";
import { createClient } from "@/lib/supabase/server";
import { checkLohnAuthorization, type LohnAuthorizationResult } from "@/lib/lohn/authorization";
import type { Branch } from "@/lib/data/branches";

export type SignInLohnUserResult =
  | { status: "success"; userId: string; fullName: string; branch: Branch }
  | { status: "invalid_credentials" }
  | { status: "unauthorized" } // authenticated, not a Lohn user, sign-out confirmed
  | { status: "error" }; // infra failure — also covers "couldn't confirm the session was closed"

/**
 * Same fail-closed contract as lib/office/auth.ts's signInOfficeUser: an
 * authenticated account without a lohn_users row never keeps a session,
 * and a failed sign-out is escalated to "error" instead of being
 * reported as an ordinary denial. The rejected-login sign-out uses scope
 * "local" — only the session just created, never the same account's
 * sessions elsewhere (e.g. a live Office session).
 */
export async function signInLohnUser(email: string, password: string): Promise<SignInLohnUserResult> {
  const supabase = await createClient("lohn");

  const { data, error } = await supabase.auth.signInWithPassword({ email, password });

  if (error) {
    if (error.code === "invalid_credentials") {
      return { status: "invalid_credentials" };
    }
    console.error("Lohn sign-in failed, code:", error.code);
    return { status: "error" };
  }

  if (!data.user) {
    return { status: "error" };
  }

  let authz: LohnAuthorizationResult;
  try {
    authz = await checkLohnAuthorization(supabase, data.user.id);
  } catch (err) {
    console.error("Lohn authorization check failed during sign-in:", err);
    const { error: signOutError } = await supabase.auth.signOut({ scope: "local" });
    if (signOutError) {
      console.error("Lohn sign-out failed after authorization error, code:", signOutError.code);
    }
    return { status: "error" };
  }

  if (authz.status === "unauthorized") {
    const { error: signOutError } = await supabase.auth.signOut({ scope: "local" });
    if (signOutError) {
      console.error("Lohn sign-out failed after unauthorized login, code:", signOutError.code);
      return { status: "error" };
    }
    return { status: "unauthorized" };
  }

  return { status: "success", userId: authz.userId, fullName: authz.fullName, branch: authz.branch };
}

export type SignOutLohnUserResult = { status: "success" } | { status: "error" };

export async function signOutLohnUser(): Promise<SignOutLohnUserResult> {
  const supabase = await createClient("lohn");

  const { error } = await supabase.auth.signOut();
  if (error) {
    console.error("Lohn sign-out failed, code:", error.code);
    return { status: "error" };
  }

  return { status: "success" };
}
