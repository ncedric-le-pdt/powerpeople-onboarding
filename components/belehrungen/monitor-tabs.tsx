import Link from "next/link";
import { clsx } from "clsx";
import {
  BELEHRUNGEN_MONITOR_LABELS,
  BELEHRUNGEN_MONITOR_VIEWS,
  buildBelehrungenHref,
  type BelehrungenAnyView,
  type BelehrungenMonitorCounts,
} from "@/lib/office/belehrungen-types";

type BelehrungenMonitorTabsProps = {
  counts: BelehrungenMonitorCounts;
  activeView: BelehrungenAnyView;
  basePath: string;
};

/**
 * The three read-only monitoring tabs (Einladungen / Wartet auf Mitarbeiter Status / Übertragungsfehler) next to the
 * cards. Shared by Office and Lohn; the section path decides where the links point.
 */
export function BelehrungenMonitorTabs({ counts, activeView, basePath }: BelehrungenMonitorTabsProps) {
  return (
    <nav aria-label="Überwachung" className="flex flex-wrap gap-2">
      {BELEHRUNGEN_MONITOR_VIEWS.map((view) => (
        <Link
          key={view}
          href={buildBelehrungenHref(view, 1, basePath)}
          aria-current={view === activeView ? "page" : undefined}
          data-testid={`monitor-tab-${view}`}
          className={clsx(
            "inline-flex items-center gap-2 rounded-full border bg-white px-4 py-2 text-sm font-medium outline-none transition hover:border-brand-pink/40 focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2",
            view === activeView ? "border-brand-pink text-brand-pink" : "border-brand-border text-brand-charcoal",
          )}
        >
          <span>{BELEHRUNGEN_MONITOR_LABELS[view]}</span>
          <span className="rounded-full bg-brand-bg-secondary px-2 py-0.5 text-xs text-brand-muted">{counts[view]}</span>
        </Link>
      ))}
    </nav>
  );
}
