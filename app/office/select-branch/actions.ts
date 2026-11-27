"use server";

import { verifyOfficeIdentity } from "@/lib/office/session";
import { writeAdminBranchCookie } from "@/lib/office/admin-branch-cookie";
import { isBranch } from "@/lib/data/branches";

export type SelectOfficeBranchActionResult = { success: true } | { success: false; error: string };

const NOT_AUTHORIZED_MESSAGE = "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.";
const UNKNOWN_BRANCH_MESSAGE = "Dieser Standort ist nicht verfügbar.";

/**
 * Stores an Administrator's branch selection. The role is read fresh from the
 * database; an Office user is refused and, even with a forged cookie, keeps
 * the assigned branch (lib/office/branch-context.ts).
 */
export async function selectOfficeBranchAction(branch: string): Promise<SelectOfficeBranchActionResult> {
  const identity = await verifyOfficeIdentity();
  if (!identity.valid || identity.role !== "admin") {
    return { success: false, error: NOT_AUTHORIZED_MESSAGE };
  }
  if (typeof branch !== "string" || !isBranch(branch)) {
    return { success: false, error: UNKNOWN_BRANCH_MESSAGE };
  }

  await writeAdminBranchCookie(identity.userId, branch);
  return { success: true };
}
