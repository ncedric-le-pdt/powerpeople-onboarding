"use client";

import { useState, type ReactNode } from "react";
import { OfficeHeader } from "@/components/office/office-header";
import { OfficeSidebar } from "@/components/office/office-sidebar";
import { AdminBranchSync } from "@/components/office/admin-branch-sync";
import type { OfficeRole } from "@/lib/office/branch-context";
import type { Branch } from "@/lib/data/branches";

type OfficeShellProps = {
  fullName: string;
  branch: Branch;
  role: OfficeRole;
  children: ReactNode;
};

// Overall dashboard structure: sidebar, header, content area. Desktop
// shows the sidebar permanently (md:static); on mobile it's an off-canvas
// drawer toggled by the header's menu button — OfficeSidebar/OfficeHeader
// are otherwise stateless, this is the one place their shared open/close
// state lives.
export function OfficeShell({ fullName, branch, role, children }: OfficeShellProps) {
  const [isSidebarOpen, setSidebarOpen] = useState(false);

  return (
    <div className="flex min-h-screen bg-brand-bg-secondary">
      {role === "admin" && <AdminBranchSync branch={branch} />}
      <OfficeSidebar isOpen={isSidebarOpen} onClose={() => setSidebarOpen(false)} />
      <div className="flex min-w-0 flex-1 flex-col">
        <OfficeHeader fullName={fullName} branch={branch} role={role} onMenuClick={() => setSidebarOpen(true)} />
        <main className="flex-1 p-4 sm:p-6 lg:p-8">{children}</main>
      </div>
    </div>
  );
}
