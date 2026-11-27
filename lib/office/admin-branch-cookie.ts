import "server-only";
import { cookies } from "next/headers";
import {
  ADMIN_BRANCH_COOKIE_NAME,
  adminBranchCookieOptions,
  serializeAdminBranchSelection,
} from "@/lib/office/branch-context";
import type { Branch } from "@/lib/data/branches";

export async function readAdminBranchCookie(): Promise<string | undefined> {
  return (await cookies()).get(ADMIN_BRANCH_COOKIE_NAME)?.value;
}

/** Only from a Server Action, after the caller verified an active Administrator. */
export async function writeAdminBranchCookie(userId: string, branch: Branch): Promise<void> {
  (await cookies()).set(
    ADMIN_BRANCH_COOKIE_NAME,
    serializeAdminBranchSelection(userId, branch),
    adminBranchCookieOptions(process.env.NODE_ENV === "production"),
  );
}

/** On every sign-in and sign-out, so a selection never outlives its session. */
export async function clearAdminBranchCookie(): Promise<void> {
  (await cookies()).delete(ADMIN_BRANCH_COOKIE_NAME);
}
