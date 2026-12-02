import Link from "next/link";
import { clsx } from "clsx";
import { buildArchiveHref, type ArchiveListParams, type ArchiveOverview, type ArchiveView } from "@/lib/office/archive-service";

type ArchiveCountBoxesProps = {
  overview: ArchiveOverview;
  params: ArchiveListParams;
  /** Page the boxes link to; defaults to the Office Archiv. */
  basePath?: string;
  /** Lohn: no Aufbewahrung box in the normal lifecycle (Archiv -> Löschprüfung). Legacy rows stay reachable via ?view=retention. */
  hideRetention?: boolean;
};

/**
 * The three count boxes of the Archive page. Plain links (no client state): Archiv shows the full table,
 * Retention the subset that reached the retention threshold with an unresolved issue, Löschprüfung the subset
 * whose handoff is ready for review with nothing unresolved and no hold. The counts come from the same
 * database scope as the tables, with the same search / outcome filter. None of the boxes deletes anything.
 */
export function ArchiveCountBoxes({ overview, params, basePath, hideRetention = false }: ArchiveCountBoxesProps) {
  const allBoxes: { view: ArchiveView; label: string; count: number; hint: string }[] = [
    { view: "archive", label: "Archiv", count: overview.archiveTotal, hint: "Inaktiv ab 5 Tagen, bis Tag 35" },
    { view: "retention", label: "Aufbewahrung", count: overview.retentionTotal, hint: "Offene Punkte oder Aufbewahrungspflicht" },
    { view: "deletion_review", label: "Löschprüfung", count: overview.deletionReviewTotal, hint: "Alles erledigt · keine Löschung" },
  ];
  const boxes = allBoxes.filter((box) => !(hideRetention && box.view === "retention"));
  const archiveHint = hideRetention ? "Nach 5 Tagen Erledigt, 30 Tage lang" : undefined;
  return (
    <div className={clsx("grid gap-4", hideRetention ? "sm:grid-cols-2" : "sm:grid-cols-3")} role="navigation" aria-label="Archivansicht">
      {boxes.map((rawBox) => {
        const box = rawBox.view === "archive" && archiveHint ? { ...rawBox, hint: archiveHint } : rawBox;
        const active = params.view === box.view;
        return (
          <Link
            key={box.view}
            href={buildArchiveHref(params, { view: box.view, page: 1 }, basePath)}
            aria-current={active ? "page" : undefined}
            data-testid={`archive-box-${box.view}`}
            className={clsx(
              "flex flex-col gap-1 rounded-2xl border bg-white p-5 outline-none transition focus-visible:ring-2 focus-visible:ring-brand-pink",
              active ? "border-brand-pink ring-1 ring-brand-pink" : "border-brand-border hover:border-brand-pink/60",
              box.view === "retention" && box.count > 0 && !active ? "border-amber-400" : "",
            )}
          >
            <span className="text-sm font-medium text-brand-muted">{box.label}</span>
            <span className="text-3xl font-semibold text-brand-charcoal" data-testid={`archive-box-${box.view}-count`}>
              {box.count}
            </span>
            <span className="text-xs text-brand-muted">{box.hint}</span>
          </Link>
        );
      })}
    </div>
  );
}
