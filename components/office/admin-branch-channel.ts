import type { Branch } from "@/lib/data/branches";

/** Tells the Administrator's other tabs that the branch changed. Convenience only: the server decides. */
export const ADMIN_BRANCH_CHANNEL = "pp-office-admin-branch";

export type AdminBranchMessage = { branch: Branch };

export function announceAdminBranch(branch: Branch): void {
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(ADMIN_BRANCH_CHANNEL);
  channel.postMessage({ branch } satisfies AdminBranchMessage);
  channel.close();
}

/**
 * A full document load, never a client-side navigation: layouts do not
 * re-render on navigation, and no list, filter, dialog or cached page of the
 * previous branch may survive.
 */
export function reloadIntoSelectedBranch(): void {
  window.location.assign("/office");
}
