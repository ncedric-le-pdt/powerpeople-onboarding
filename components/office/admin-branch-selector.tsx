"use client";

import { useState } from "react";
import { selectOfficeBranchAction } from "@/app/office/select-branch/actions";
import { announceAdminBranch, reloadIntoSelectedBranch } from "@/components/office/admin-branch-channel";
import { BRANCH_VALUES, isBranch, type Branch } from "@/lib/data/branches";

const FAILED_MESSAGE = "Der Standort konnte nicht gewechselt werden.";

/** The Administrator's branch switch, in place of the Office user's read-only branch badge. */
export function AdminBranchSelector({ branch }: { branch: Branch }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function switchTo(next: string) {
    if (!isBranch(next) || next === branch) return;
    setPending(true);
    setError(null);
    let result: Awaited<ReturnType<typeof selectOfficeBranchAction>>;
    try {
      result = await selectOfficeBranchAction(next);
    } catch {
      result = { success: false, error: FAILED_MESSAGE };
    }
    if (!result.success) {
      setPending(false);
      setError(result.error);
      return;
    }
    announceAdminBranch(next);
    reloadIntoSelectedBranch();
  }

  return (
    <span className="flex items-center gap-2">
      <select
        aria-label="Standort wählen"
        data-testid="branch-selector"
        value={branch}
        disabled={pending}
        onChange={(event) => switchTo(event.target.value)}
        className="rounded-full border border-brand-border bg-brand-bg-secondary px-2.5 py-0.5 text-xs font-medium text-brand-charcoal outline-none focus-visible:ring-2 focus-visible:ring-brand-pink disabled:opacity-60"
      >
        {BRANCH_VALUES.map((value) => (
          <option key={value} value={value}>
            {value}
          </option>
        ))}
      </select>
      {error && (
        <span role="alert" className="text-xs text-red-600">
          {error}
        </span>
      )}
    </span>
  );
}
