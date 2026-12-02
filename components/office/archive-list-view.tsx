import Link from "next/link";
import { Card } from "@/components/ui/card";
import { ArchiveTable } from "@/components/office/archive-table";
import { ArchiveCountBoxes } from "@/components/office/archive-count-boxes";
import { RetentionTable } from "@/components/office/retention-table";
import { DeletionReviewTable } from "@/components/office/deletion-review-table";
import { FindScope } from "@/components/office/find-in-table";
import type { ArchiveDetailLink } from "@/lib/office/archive-detail-link";
import {
  ARCHIVE_PAGE_SIZE,
  buildArchiveHref,
  type ArchiveListParams,
  type ArchiveOverview,
  type ArchivedApplicantItem,
} from "@/lib/office/archive-service";

export type ArchiveListViewProps = {
  /** Page the filter form, count boxes, pagination and find-in-table stay on. */
  basePath: string;
  /** Find-in-table backend for this role. */
  findEndpoint?: string;
  /** Find source understood by `findEndpoint`; defaults to the "archive" source. */
  findSource?: string;
  /** Where the names link to; defaults to the Lohn archive detail page. */
  detailLink?: ArchiveDetailLink;
  /** Hides state-changing row actions (roles without those rights). */
  readOnly?: boolean;
  /** retention_handoff_enabled; the Löschprüfung table shows the handoff status only while it is on. */
  handoffEnabled?: boolean;
  /** Lohn: Aufbewahrung is not a stage of the normal lifecycle; rows already there are reachable through a notice. */
  hideRetentionBox?: boolean;
  params: ArchiveListParams;
  result: { items: ArchivedApplicantItem[]; totalCount: number };
  overview: ArchiveOverview;
  intro: string;
  deletionReviewNote: string;
};

/**
 * Archiv / Aufbewahrung / Löschprüfung, one presentation, owned by Lohn: the Lohn page loads the data
 * (through its own authorization) and chooses basePath, find endpoint and detail link. Search and the outcome filter are plain GET parameters.
 */
export function ArchiveListView({
  basePath,
  findEndpoint,
  findSource = "archive",
  detailLink,
  readOnly = false,
  handoffEnabled = false,
  hideRetentionBox = false,
  params,
  result,
  overview,
  intro,
  deletionReviewNote,
}: ArchiveListViewProps) {
  const retention = params.view === "retention";
  const deletionReview = params.view === "deletion_review";
  const totalPages = Math.max(1, Math.ceil(result.totalCount / ARCHIVE_PAGE_SIZE));
  const filtered = params.search !== null || params.outcome !== null;

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold text-brand-charcoal">Archiv</h1>
        <p className="mt-1 text-sm text-brand-muted">{intro}</p>
      </div>

      <ArchiveCountBoxes overview={overview} params={params} basePath={basePath} hideRetention={hideRetentionBox} />

      {hideRetentionBox && overview.retentionTotal > 0 && !retention ? (
        <p role="note" data-testid="legacy-retention-notice" className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950">
          {overview.retentionTotal === 1
            ? "1 Person befindet sich noch im früheren Status Aufbewahrung (Altbestand, offene Prüfung). "
            : `${overview.retentionTotal} Personen befinden sich noch im früheren Status Aufbewahrung (Altbestand, offene Prüfung). `}
          <Link href={buildArchiveHref(params, { view: "retention", page: 1 }, basePath)} className="font-semibold underline underline-offset-2">
            Altbestand ansehen
          </Link>
        </p>
      ) : null}

      {hideRetentionBox && retention ? (
        <p role="note" data-testid="legacy-retention-banner" className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950">
          Altbestand: Diese Personen waren bereits in der Aufbewahrung. Neue Archivierungen gehen nach 30 Tagen direkt in die Löschprüfung.{" "}
          <Link href={buildArchiveHref(params, { view: "archive", page: 1 }, basePath)} className="font-semibold underline underline-offset-2">
            Zurück zum Archiv
          </Link>
        </p>
      ) : null}

      {deletionReview ? (
        <p role="note" className="rounded-xl border border-brand-border bg-white px-4 py-3 text-sm text-brand-muted">
          {deletionReviewNote}
        </p>
      ) : null}

      <form method="get" action={basePath} className="flex flex-col gap-3 sm:flex-row sm:items-end">
        {params.view !== "archive" ? <input type="hidden" name="view" value={params.view} /> : null}
        {params.search ? <input type="hidden" name="search" value={params.search} /> : null}
        <label className="flex flex-col gap-1 text-sm font-medium text-brand-charcoal">
          Ergebnis
          <select
            name="outcome"
            defaultValue={params.outcome ?? ""}
            className="rounded-lg border border-brand-border bg-white px-4 py-2.5 text-brand-charcoal outline-none focus:border-brand-pink focus:ring-2 focus:ring-brand-pink/30"
          >
            <option value="">Alle</option>
            <option value="active">Aktiv</option>
            <option value="nicht_angetreten">Nicht angetreten</option>
            <option value="manuell_erledigt">Manuell erledigt</option>
          </select>
        </label>
        <button
          type="submit"
          className="rounded-lg bg-brand-charcoal px-5 py-2.5 text-sm font-semibold text-white outline-none hover:bg-brand-charcoal/90 focus-visible:ring-2 focus-visible:ring-brand-charcoal focus-visible:ring-offset-2"
        >
          Filtern
        </button>
      </form>

      <FindScope
        source={findSource}
        endpoint={findEndpoint}
        basePath={basePath}
        page={params.page}
        params={{ view: params.view, ...(params.outcome ? { outcome: params.outcome } : {}) }}
        placeholder="Name der Person suchen"
      >
      {result.items.length === 0 ? (
        <Card className="flex min-h-[160px] flex-col items-center justify-center gap-2 text-center">
          <h2 className="text-base font-semibold text-brand-charcoal">
            {filtered
              ? "Keine Ergebnisse"
              : deletionReview
                ? "Nichts zur Löschprüfung bereit"
                : retention
                  ? "Keine offenen Aufbewahrungsprüfungen"
                  : "Das Archiv ist leer"}
          </h2>
          <p className="max-w-sm text-sm text-brand-muted">
            {filtered
              ? "Keine archivierten Bewerber:innen entsprechen der Suche oder dem Filter."
              : deletionReview
                ? "Noch niemand hat eine bereite Aufbewahrungsübergabe ohne offene Punkte und ohne Sperre."
                : retention
                  ? "Niemand hat nach 30 Tagen im Archiv noch offene Unterlagen oder Anfragen."
                  : "Archivierte Bewerber:innen erscheinen hier."}
          </p>
        </Card>
      ) : (
        <>
          {deletionReview ? (
            <DeletionReviewTable items={result.items} detailLink={detailLink} readOnly={readOnly} handoffEnabled={handoffEnabled} />
          ) : retention ? (
            <RetentionTable items={result.items} detailLink={detailLink} readOnly={readOnly} />
          ) : (
            <ArchiveTable items={result.items} detailLink={detailLink} readOnly={readOnly} />
          )}
          <nav aria-label="Seiten" className="flex items-center justify-between text-sm text-brand-muted">
            <span>
              Seite {params.page} von {totalPages} · {result.totalCount} {result.totalCount === 1 ? "Eintrag" : "Einträge"}
            </span>
            <span className="flex gap-4">
              {params.page > 1 && (
                <Link href={buildArchiveHref(params, { page: params.page - 1 }, basePath)} className="font-medium text-brand-pink hover:underline">
                  Zurück
                </Link>
              )}
              {params.page < totalPages && (
                <Link href={buildArchiveHref(params, { page: params.page + 1 }, basePath)} className="font-medium text-brand-pink hover:underline">
                  Weiter
                </Link>
              )}
            </span>
          </nav>
        </>
      )}
      </FindScope>
    </div>
  );
}
