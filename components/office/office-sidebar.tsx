"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { clsx } from "clsx";
import { Archive, History, LayoutDashboard, Mail, MessageSquare, RefreshCw, ShieldCheck, Users, X } from "lucide-react";
import { Fragment, type ComponentType } from "react";

type OfficeNavItem = {
  label: string;
  href: string;
  icon: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
};

// Ticket 5.13.2B adds the second real destination (Bewerber:innen).
// Batch Export + Export History adds the third (Exportverlauf) — the
// global, cross-applicant history view at /office/export-history,
// distinct from and in addition to the per-applicant Exportverlauf
// dialog on the applicant detail page. Reminder & Missing Documents
// Workflow adds the fourth (Kommunikationsverlauf) — the identical
// global/per-applicant split, this time for reminder and Nachreichung
// history. The active-highlighting logic below already generalizes to
// any number of items, so future tickets only need to extend this
// array. Ticket P1-C adds Einladungen (Zvoove import -> invitation ->
// onboarding status).
const NAV_ITEMS: OfficeNavItem[] = [
  { label: "Dashboard", href: "/office", icon: LayoutDashboard },
  { label: "Bewerber:innen", href: "/office/applicants", icon: Users },
  { label: "Aktualisierung", href: "/office/updates", icon: RefreshCw },
  { label: "Einladungen", href: "/office/invitations", icon: Mail },
  { label: "Exportverlauf", href: "/office/export-history", icon: History },
  { label: "Archiv", href: "/office/archive", icon: Archive },
  { label: "Kommunikationsverlauf", href: "/office/communication-history", icon: MessageSquare },
];

// Belehrungen module (B1): its own bold section heading in the lower,
// previously empty part of the sidebar, below the main navigation.
// matchPrefix keeps the item highlighted on the employee detail pages
// under /office/belehrungen/[applicantId] too.
const BELEHRUNGEN_HEADING = "BELEHRUNGEN";
const BELEHRUNGEN_NAV_ITEMS: (OfficeNavItem & { matchPrefix?: boolean })[] = [
  { label: "Belehrungen", href: "/office/belehrungen", icon: ShieldCheck, matchPrefix: true },
];

type OfficeSidebarProps = {
  isOpen: boolean;
  onClose: () => void;
  /** Outstanding retention reviews of the branch (badge on Archiv); null/0 shows no badge. */
  retentionReviewCount?: number | null;
};

export function OfficeSidebar({ isOpen, onClose, retentionReviewCount = null }: OfficeSidebarProps) {
  const pathname = usePathname();

  function renderNavItem(item: OfficeNavItem, isActive: boolean) {
    const Icon = item.icon;
    const showBadge = item.href === "/office/archive" && !!retentionReviewCount;
    return (
      <Fragment key={item.href}>
      <Link
        href={item.href}
        onClick={onClose}
        aria-current={isActive ? "page" : undefined}
        aria-describedby={item.href === "/office/archive" && retentionReviewCount ? "archive-retention-badge-description" : undefined}
        className={clsx(
          "flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition",
          isActive ? "bg-brand-pink/10 text-brand-pink" : "text-brand-charcoal hover:bg-brand-bg-secondary",
        )}
      >
        <Icon className="size-5" aria-hidden={true} />
        {item.label}
        {item.href === "/office/archive" && retentionReviewCount ? (
          <>
            {/* aria-hidden keeps the link's accessible name "Archiv"; the description (below the link) carries the count */}
            <span
              aria-hidden="true"
              data-testid="archive-retention-badge"
              className="ml-auto inline-flex min-w-5 items-center justify-center rounded-full bg-amber-500 px-1.5 text-xs font-semibold text-white"
            >
              {retentionReviewCount}
            </span>
          </>
        ) : null}
      </Link>
      {showBadge ? (
        <span id="archive-retention-badge-description" className="sr-only">
          {retentionReviewCount === 1 ? "1 offene Aufbewahrungsprüfung" : `${retentionReviewCount} offene Aufbewahrungsprüfungen`}
        </span>
      ) : null}
      </Fragment>
    );
  }

  return (
    <>
      {isOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/30 md:hidden"
          onClick={onClose}
          aria-hidden="true"
        />
      )}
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
          {NAV_ITEMS.map((item) => renderNavItem(item, pathname === item.href))}
        </nav>
        {/* BELEHRUNGEN_GROUP_GAP: the first group has no bottom padding and
            this one no top padding, so the visible gap between the last
            Office item (Kommunikationsverlauf) and the heading is exactly
            mt-[189px] (~5 cm). No divider. The aside scrolls, so the gap
            never makes the lower group unreachable on short screens. */}
        <nav
          className="mt-[189px] flex flex-col gap-1 px-3 pb-3 pt-0"
          aria-labelledby="sidebar-belehrungen-heading"
          data-testid="sidebar-belehrungen-group"
        >
          {/* A <p>, not a heading: pages under /office assert on their own h2 sections. */}
          <p
            id="sidebar-belehrungen-heading"
            className="px-3 pb-1 pt-0 text-xs font-bold uppercase tracking-wider text-brand-charcoal"
          >
            {BELEHRUNGEN_HEADING}
          </p>
          {BELEHRUNGEN_NAV_ITEMS.map((item) =>
            renderNavItem(
              item,
              pathname === item.href || (!!item.matchPrefix && pathname.startsWith(`${item.href}/`)),
            ),
          )}
        </nav>
      </aside>
    </>
  );
}
