// Which branch an Office request works in. Pure rules only: no cookies, no
// database, so they can be tested exhaustively. The caller supplies `userId`,
// `role` and `assignedBranch` from a verified session and a fresh office_users
// read, never from the browser.
//
// The only browser-controlled input is `selectionCookie`, and it is read for
// Administrators alone.

import { isBranch, type Branch } from "@/lib/data/branches";

export type OfficeRole = "office" | "admin";

/** Administrator's selected branch. Server-set; carries no authorization on its own. */
export const ADMIN_BRANCH_COOKIE_NAME = "pp-office-admin-branch";

/**
 * Path "/" because /api/office/find is outside /office. No maxAge: the
 * selection lives at most as long as the browser session and is deleted on
 * sign-out and sign-in.
 */
export function adminBranchCookieOptions(secure: boolean) {
  return { httpOnly: true, sameSite: "lax" as const, secure, path: "/" };
}

/** Bound to the account, so a selection never carries over to another sign-in. */
export function serializeAdminBranchSelection(userId: string, branch: Branch): string {
  return `${userId}:${branch}`;
}

export function parseAdminBranchSelection(value: string | undefined, userId: string): Branch | null {
  if (!value || !userId) return null;
  const prefix = `${userId}:`;
  if (!value.startsWith(prefix)) return null;
  const branch = value.slice(prefix.length);
  return isBranch(branch) ? branch : null;
}

export type OfficeBranchContext =
  | { status: "ok"; branch: Branch }
  /** Administrator without a valid selection: no data may be read or changed. */
  | { status: "branch_required" }
  /** An Office account without a valid assigned branch: deny. */
  | { status: "invalid_account" };

export function resolveOfficeBranchContext(input: {
  userId: string;
  role: string;
  assignedBranch: string | null;
  selectionCookie: string | undefined;
}): OfficeBranchContext {
  if (input.role === "office") {
    return input.assignedBranch !== null && isBranch(input.assignedBranch)
      ? { status: "ok", branch: input.assignedBranch }
      : { status: "invalid_account" };
  }
  if (input.role !== "admin") return { status: "invalid_account" };

  const selected = parseAdminBranchSelection(input.selectionCookie, input.userId);
  return selected === null ? { status: "branch_required" } : { status: "ok", branch: selected };
}

/** "Erledigt" on a Belehrungen transfer error (Übertragungsfehler). Administrators only; the database enforces it too. */
export function canResolveTransferErrors(role: string): boolean {
  return role === "admin";
}

/** "Erledigt" and "Nicht erforderlich" on a document requirement. The database enforces the same rule. */
export function canResolveDocumentRequirements(role: string): boolean {
  return role === "admin";
}
