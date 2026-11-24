"use client";

import { useState, type ReactNode } from "react";
import { LohnHeader } from "@/components/lohn/lohn-header";
import { LohnSidebar } from "@/components/lohn/lohn-sidebar";
import type { Branch } from "@/lib/data/branches";

type LohnShellProps = {
  fullName: string;
  branch: Branch;
  retentionReviewCount?: number | null;
  children: ReactNode;
};

export function LohnShell({ fullName, branch, retentionReviewCount = null, children }: LohnShellProps) {
  const [isSidebarOpen, setSidebarOpen] = useState(false);

  return (
    <div className="flex min-h-screen bg-brand-bg-secondary">
      <LohnSidebar isOpen={isSidebarOpen} onClose={() => setSidebarOpen(false)} retentionReviewCount={retentionReviewCount} />
      <div className="flex min-w-0 flex-1 flex-col">
        <LohnHeader fullName={fullName} branch={branch} onMenuClick={() => setSidebarOpen(true)} />
        <main className="flex-1 p-4 sm:p-6 lg:p-8">{children}</main>
      </div>
    </div>
  );
}
