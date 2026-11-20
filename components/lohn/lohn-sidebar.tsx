"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { clsx } from "clsx";
import { CheckCheck, Clock, GraduationCap, LayoutDashboard, PackageCheck, X } from "lucide-react";
import type { ComponentType } from "react";

type LohnNavItem = {
  label: string;
  href: string;
  icon: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
};

const NAV_ITEMS: LohnNavItem[] = [
  { label: "Dashboard", href: "/lohn", icon: LayoutDashboard },
  { label: "Exportiert", href: "/lohn/exported", icon: PackageCheck },
  { label: "Aktualisiert", href: "/lohn/recent", icon: Clock },
  { label: "Erledigt", href: "/lohn/completed", icon: CheckCheck },
  { label: "Belehrungen", href: "/lohn/belehrungen", icon: GraduationCap },
];

type LohnSidebarProps = {
  isOpen: boolean;
  onClose: () => void;
};

export function LohnSidebar({ isOpen, onClose }: LohnSidebarProps) {
  const pathname = usePathname();

  return (
    <>
      {isOpen && <div className="fixed inset-0 z-30 bg-black/30 md:hidden" onClick={onClose} aria-hidden="true" />}
      <aside
        className={clsx(
          "fixed inset-y-0 left-0 z-40 w-64 shrink-0 border-r border-brand-border bg-white transition-transform duration-200 md:static md:z-auto md:translate-x-0",
          isOpen ? "translate-x-0" : "-translate-x-full",
        )}
        aria-label="Hauptnavigation"
      >
        <div className="flex items-center justify-between px-4 py-4 md:hidden">
          <span className="font-semibold text-brand-charcoal">Menü</span>
          <button
            type="button"
            onClick={onClose}
            aria-label="Menü schließen"
            className="rounded-lg p-1.5 text-brand-muted outline-none transition hover:bg-brand-bg-secondary focus-visible:ring-2 focus-visible:ring-brand-pink"
          >
            <X className="size-5" aria-hidden="true" />
          </button>
        </div>
        <nav className="flex flex-col gap-1 p-3">
          {NAV_ITEMS.map((item) => {
            const isActive = pathname === item.href || (item.href !== "/lohn" && pathname.startsWith(`${item.href}/`));
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={onClose}
                aria-current={isActive ? "page" : undefined}
                className={clsx(
                  "flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition",
                  isActive ? "bg-brand-pink/10 text-brand-pink" : "text-brand-charcoal hover:bg-brand-bg-secondary",
                )}
              >
                <Icon className="size-5" aria-hidden={true} />
                {item.label}
              </Link>
            );
          })}
        </nav>
      </aside>
    </>
  );
}
