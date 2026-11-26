"use client";

import { useEffect } from "react";
import {
  ADMIN_BRANCH_CHANNEL,
  reloadIntoSelectedBranch,
  type AdminBranchMessage,
} from "@/components/office/admin-branch-channel";
import type { Branch } from "@/lib/data/branches";

/**
 * Reloads this tab when another tab switches to a different branch. A
 * usability aid only: a change submitted from a stale tab is refused by the
 * server, because its record does not belong to the selected branch.
 */
export function AdminBranchSync({ branch }: { branch: Branch }) {
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(ADMIN_BRANCH_CHANNEL);
    channel.onmessage = (event: MessageEvent<AdminBranchMessage>) => {
      if (event.data?.branch !== branch) reloadIntoSelectedBranch();
    };
    return () => channel.close();
  }, [branch]);

  return null;
}
