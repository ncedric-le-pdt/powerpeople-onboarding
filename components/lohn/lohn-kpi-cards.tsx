import Link from "next/link";
import type { LohnReviewCounts } from "@/lib/lohn/review-service";

type LohnKpiCardsProps = {
  counts: LohnReviewCounts;
};

/** Exportiert / Nachreichung offen / Erledigt — each card opens its full list. */
export function LohnKpiCards({ counts }: LohnKpiCardsProps) {
  const cards = [
    { key: "exported", label: "Exportiert", count: counts.exported, href: "/lohn/exported" },
    { key: "recent", label: "Nachreichung offen", count: counts.nachreichung, href: "/lohn/recent" },
    { key: "completed", label: "Erledigt", count: counts.completed, href: "/lohn/completed" },
  ];

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 sm:gap-4">
      {cards.map((card) => (
        <Link
          key={card.key}
          href={card.href}
          className="flex flex-col gap-1 rounded-2xl border border-brand-border bg-white p-4 shadow-sm outline-none transition hover:border-brand-pink/40 hover:shadow-md focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2 sm:p-5"
        >
          <span className="text-2xl font-bold text-brand-charcoal">{card.count}</span>
          <span className="text-sm text-brand-muted">{card.label}</span>
        </Link>
      ))}
    </div>
  );
}
