"use client";

import { useState } from "react";
import { Menu, LogOut } from "lucide-react";
import { officeSignOutAction } from "@/app/office/(dashboard)/actions";
import { BranchBadge } from "@/components/ui/branch-badge";
import { AdminBranchSelector } from "@/components/office/admin-branch-selector";
import type { OfficeRole } from "@/lib/office/branch-context";
import type { Branch } from "@/lib/data/branches";

type OfficeHeaderProps = {
  fullName: string;
  branch: Branch;
  /** Defaults to the restricted role: only an Administrator gets the branch selector. */
  role?: OfficeRole;
  onMenuClick: () => void;
};

export function OfficeHeader({ fullName, branch, role = "office", onMenuClick }: OfficeHeaderProps) {
  const [error, setError] = useState<string | null>(null);
  const [isSigningOut, setIsSigningOut] = useState(false);

  const handleLogout = async () => {
    setError(null);
    setIsSigningOut(true);
    const result = await officeSignOutAction();
    // A successful sign-out never reaches here — officeSignOutAction
    // redirect()s server-side and the call above never resolves normally.
    setIsSigningOut(false);
    if (result?.error) {
      setError(result.error);
    }
  };

  return (
    <header className="border-b border-brand-border bg-white">
      <div className="flex items-center justify-between px-4 py-3 sm:px-6">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onMenuClick}
            aria-label="Menü öffnen"
            className="rounded-lg p-1.5 text-brand-muted outline-none transition hover:bg-brand-bg-secondary focus-visible:ring-2 focus-visible:ring-brand-pink md:hidden"
          >
            <Menu className="size-5" aria-hidden="true" />
          </button>
          <span className="font-semibold text-brand-charcoal">PowerPeople Office</span>
          {role === "admin" ? <AdminBranchSelector branch={branch} /> : <BranchBadge branch={branch} />}
        </div>

        <div className="flex items-center gap-4">
          <span className="hidden text-sm text-brand-muted sm:inline">{fullName}</span>
          <button
            type="button"
            onClick={handleLogout}
            disabled={isSigningOut}
            className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium text-brand-charcoal outline-none transition hover:bg-brand-bg-secondary focus-visible:ring-2 focus-visible:ring-brand-pink disabled:cursor-not-allowed disabled:opacity-60"
          >
            <LogOut className="size-4" aria-hidden="true" />
            Abmelden
          </button>
        </div>
      </div>
      {error && (
        <div className="border-t border-red-100 bg-red-50 px-4 py-2 sm:px-6">
          <p role="alert" className="text-sm text-red-600">
            {error}
          </p>
        </div>
      )}
    </header>
  );
}
