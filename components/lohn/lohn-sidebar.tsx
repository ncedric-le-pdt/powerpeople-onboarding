"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { clsx } from "clsx";
import { CheckCheck, Clock, LayoutDashboard, PackageCheck, ShieldCheck, X } from "lucide-react";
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
];

// Belehrungen: same separate section as in the Office sidebar (own bold heading, same gap and item styling).
// matchPrefix keeps the item highlighted on pages below /lohn/belehrungen.
const BELEHRUNGEN_HEADING = "BELEHRUNGEN";
const BELEHRUNGEN_NAV_ITEMS: (LohnNavItem & { matchPrefix?: boolean })[] = [
  { label: "Belehrungen", href: "/lohn/belehrungen", icon: ShieldCheck, matchPrefix: true },
];

type LohnSidebarProps = {
  isOpen: boolean;
  onClose: () => void;
};

export function LohnSidebar({ isOpen, onClose }: LohnSidebarProps) {
  const pathname = usePathname();

  function renderNavItem(item: LohnNavItem, isActive: boolean) {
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
  }

  return (
    <>
      {isOpen && <div className="fixed inset-0 z-30 bg-black/30 md:hidden" onClick={onClose} aria-hidden="true" />}
      <aside
        className={clsx(
          "fixed inset-y-0 left-0 z-40 w-64 shrink-0 overflow-y-auto border-r border-brand-border bg-white transition-transform duration-200 md:static md:z-auto md:translate-x-0",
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
        <nav className="flex flex-col gap-1 px-3 pb-0 pt-3">
          {NAV_ITEMS.map((item) =>
            renderNavItem(item, pathname === item.href || (item.href !== "/lohn" && pathname.startsWith(`${item.href}/`))),
          )}
        </nav>
        {/* Same spacing as the Office sidebar: mt-[189px] gap, no divider; the aside scrolls on short screens. */}
        <nav
          className="mt-[189px] flex flex-col gap-1 px-3 pb-3 pt-0"
          aria-labelledby="sidebar-belehrungen-heading"
          data-testid="sidebar-belehrungen-group"
        >
          <p
            id="sidebar-belehrungen-heading"
            className="px-3 pb-1 pt-0 text-xs font-bold uppercase tracking-wider text-brand-charcoal"
          >
            {BELEHRUNGEN_HEADING}
          </p>
          {BELEHRUNGEN_NAV_ITEMS.map((item) =>
            renderNavItem(item, pathname === item.href || (!!item.matchPrefix && pathname.startsWith(`${item.href}/`))),
          )}
        </nav>
      </aside>
    </>
  );
}
