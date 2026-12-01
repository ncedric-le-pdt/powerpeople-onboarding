"use client";

import { useState } from "react";
import { officeSignOutAction } from "@/app/office/(dashboard)/actions";
import { selectOfficeBranchAction } from "@/app/office/select-branch/actions";
import { announceAdminBranch, reloadIntoSelectedBranch } from "@/components/office/admin-branch-channel";
import { Button } from "@/components/ui/button";
import { BRANCH_VALUES, type Branch } from "@/lib/data/branches";

const FAILED_MESSAGE = "Der Standort konnte nicht gewählt werden. Bitte versuchen Sie es erneut.";

export function AdminBranchChooser() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function choose(branch: Branch) {
    setPending(true);
    setError(null);
    let result: Awaited<ReturnType<typeof selectOfficeBranchAction>>;
    try {
      result = await selectOfficeBranchAction(branch);
    } catch {
      result = { success: false, error: FAILED_MESSAGE };
    }
    if (!result.success) {
      setPending(false);
      setError(result.error);
      return;
    }
    announceAdminBranch(branch);
    reloadIntoSelectedBranch();
  }

  async function signOut() {
    setError(null);
    const result = await officeSignOutAction();
    if (result?.error) setError(result.error);
  }

  return (
    <div className="flex flex-col gap-3">
      {BRANCH_VALUES.map((branch) => (
        <Button key={branch} type="button" variant="secondary" disabled={pending} onClick={() => choose(branch)}>
          {branch}
        </Button>
      ))}
      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
      <button
        type="button"
        onClick={signOut}
        className="mt-2 text-sm font-medium text-brand-muted outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink"
      >
        Abmelden
      </button>
    </div>
  );
}
