import "server-only";
import { createClient } from "@/lib/supabase/server";
import {
  checkOfficeAuthorization,
  type OfficeAuthorizationResult,
} from "@/lib/office/authorization";
import { clearAdminBranchCookie } from "@/lib/office/admin-branch-cookie";
import type { OfficeRole } from "@/lib/office/branch-context";
import type { Branch } from "@/lib/data/branches";

export type SignInOfficeUserResult =
  | { status: "success"; userId: string; fullName: string; role: OfficeRole; branch: Branch | null }
  | { status: "invalid_credentials" }
  | { status: "unauthorized" } // authenticated, not an office user, sign-out confirmed
  | { status: "error" }; // infra failure — also covers "couldn't confirm the session was closed"

/**
 * Signs in with Supabase Auth, then checks office_users authorization on
 * the same (now-authenticated) client before considering the sign-in
 * successful. An authenticated-but-unauthorized account never keeps a
 * live session: signOut() is called before returning, and its own
 * result is checked explicitly (it returns `{ error }`, it does not
 * throw) — a failed sign-out is a security failure and escalates to
 * `status: "error"`, never silently reported as `unauthorized` (which
 * would imply the fail-closed guarantee held when it might not have).
 */
export async function signInOfficeUser(
  email: string,
  password: string,
): Promise<SignInOfficeUserResult> {
  // A new sign-in never inherits an earlier branch selection.
  await clearAdminBranchCookie();
  const supabase = await createClient("office");

  const { data, error } = await supabase.auth.signInWithPassword({ email, password });

  if (error) {
    if (error.code === "invalid_credentials") {
      return { status: "invalid_credentials" };
    }
    console.error("Office sign-in failed, code:", error.code);
    return { status: "error" };
  }

  if (!data.user) {
    return { status: "error" };
  }

  let authz: OfficeAuthorizationResult;
  try {
    authz = await checkOfficeAuthorization(supabase, data.user.id);
  } catch (err) {
    // A genuine office_users query failure, not "not an office user".
    // Still attempt to close the session, with the same explicit,
    // checked handling as the unauthorized branch below.
    console.error("Office authorization check failed during sign-in:", err);
    const { error: signOutError } = await supabase.auth.signOut({ scope: "local" });
    if (signOutError) {
      console.error(
        "Office sign-out failed after authorization error, code:",
        signOutError.code,
      );
    }
    return { status: "error" };
  }

  if (authz.status === "unauthorized") {
    const { error: signOutError } = await supabase.auth.signOut({ scope: "local" });
    if (signOutError) {
      // A session for an unauthorized account may still be live — a
      // security failure, not an ordinary "not an office user" denial.
      // Escalate rather than returning `unauthorized` as if sign-out (and
      // therefore the fail-closed guarantee) had succeeded.
      console.error(
        "Office sign-out failed after unauthorized login, code:",
        signOutError.code,
      );
      return { status: "error" };
    }
    return { status: "unauthorized" };
  }

  return {
    status: "success",
    userId: authz.userId,
    fullName: authz.fullName,
    role: authz.role,
    branch: authz.branch,
  };
}

export type SignOutOfficeUserResult = { status: "success" } | { status: "error" };

export async function signOutOfficeUser(): Promise<SignOutOfficeUserResult> {
  // Cleared first: even a failed sign-out leaves no branch selected.
  await clearAdminBranchCookie();
  const supabase = await createClient("office");

  const { error } = await supabase.auth.signOut();
  if (error) {
    console.error("Office sign-out failed, code:", error.code);
    return { status: "error" };
  }

  return { status: "success" };
}
