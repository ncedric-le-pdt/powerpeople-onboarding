import Link from "next/link";
import { clsx } from "clsx";
import {
  BELEHRUNGEN_VIEWS,
  BELEHRUNGEN_VIEW_LABELS,
  buildBelehrungenHref,
  OFFICE_BELEHRUNGEN_PATH,
  type BelehrungenAnyView,
  type BelehrungenCounts,
} from "@/lib/office/belehrungen-types";

type BelehrungenCardsProps = {
  counts: BelehrungenCounts;
  activeView: BelehrungenAnyView;
  basePath?: string;
};

/**
 * The four Belehrungen dashboard cards — Exportiert / Geschickt / Noch
 * offen / Abgegeben. Same card styling as DashboardKpiCards; each card
 * links to its own view of the list below, and the selected card is
 * marked with aria-current. Counts are real, database-backed numbers
 * passed in by the page (a zero is a valid count and still renders).
 */
export function BelehrungenCards({ counts, activeView, basePath = OFFICE_BELEHRUNGEN_PATH }: BelehrungenCardsProps) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
      {BELEHRUNGEN_VIEWS.map((view) => (
        <Link
          key={view}
          href={buildBelehrungenHref(view, 1, basePath)}
          aria-current={view === activeView ? "page" : undefined}
          className={clsx(
            "flex flex-col gap-1 rounded-2xl border bg-white p-4 shadow-sm outline-none transition hover:border-brand-pink/40 hover:shadow-md focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2 sm:p-5",
            view === activeView ? "border-brand-pink" : "border-brand-border",
          )}
        >
          <span className="text-2xl font-bold text-brand-charcoal">{counts[view]}</span>
          <span className="text-sm text-brand-muted">{BELEHRUNGEN_VIEW_LABELS[view]}</span>
        </Link>
      ))}
    </div>
  );
}
