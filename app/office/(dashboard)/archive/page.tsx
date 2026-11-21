import type { Metadata } from "next";
import Link from "next/link";
import { Card } from "@/components/ui/card";
import { ArchiveTable } from "@/components/office/archive-table";
import { ArchiveCountBoxes } from "@/components/office/archive-count-boxes";
import { RetentionTable } from "@/components/office/retention-table";
import { DeletionReviewTable } from "@/components/office/deletion-review-table";
import {
  ARCHIVE_PAGE_SIZE,
  buildArchiveHref,
  getArchiveOverview,
  listArchivedApplicants,
  parseArchiveListParams,
} from "@/lib/office/archive-service";
import { resolveOfficeBranch } from "@/lib/office/session";

export const metadata: Metadata = {
  title: "Archiv | PowerPeople Office",
};

type OfficeArchivePageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/**
 * Archiv: applicants that left the active Office views. Server component;
 * search and the outcome filter are plain GET parameters, normalized by
 * parseArchiveListParams, and the list RPC is branch-scoped in the database.
 */
export default async function OfficeArchivePage({ searchParams }: OfficeArchivePageProps) {
  const session = await resolveOfficeBranch();
  if (!session.valid) {
    return null;
  }
  const params = parseArchiveListParams(await searchParams);
  // Boxes and table read the same database scope, so a box always equals the rows of its table.
  const [result, overview] = await Promise.all([
    listArchivedApplicants(session.branch, params),
    getArchiveOverview(session.branch, { search: params.search, outcome: params.outcome }),
  ]);
  const retention = params.view === "retention";
  const deletionReview = params.view === "deletion_review";
  const totalPages = Math.max(1, Math.ceil(result.totalCount / ARCHIVE_PAGE_SIZE));
  const filtered = params.search !== null || params.outcome !== null;

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold text-brand-charcoal">Archiv</h1>
        <p className="mt-1 text-sm text-brand-muted">
          Archivierte Bewerber:innen. Alle Daten bleiben erhalten; „Wiederherstellen“ bringt eine Person zurück in die Office-Ansichten.
        </p>
      </div>

      <ArchiveCountBoxes overview={overview} params={params} />

      {deletionReview ? (
        <p role="note" className="rounded-xl border border-brand-border bg-white px-4 py-3 text-sm text-brand-muted">
          Löschprüfung zeigt archivierte Personen, deren Aufbewahrungsprüfung bereit ist: keine offenen Unterlagen oder
          Anfragen, keine aktive Sperre, kein offener Export. Das ist Prüfmaterial und keine Freigabe zur Löschung. Die
          Auswahl dient nur der Vorbereitung; Löschen ist noch nicht verfügbar und es wird nichts automatisch gelöscht.
        </p>
      ) : null}

      <form method="get" action="/office/archive" role="search" className="flex flex-col gap-3 sm:flex-row sm:items-end">
        {params.view !== "archive" ? <input type="hidden" name="view" value={params.view} /> : null}
        <label className="flex flex-1 flex-col gap-1 text-sm font-medium text-brand-charcoal">
          Suche
          <input
            type="search"
            name="search"
            defaultValue={params.search ?? ""}
            placeholder="Name, E-Mail, Personalnummer oder ID"
            className="rounded-lg border border-brand-border bg-white px-4 py-2.5 text-brand-charcoal outline-none focus:border-brand-pink focus:ring-2 focus:ring-brand-pink/30"
          />
        </label>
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
          Suchen
        </button>
      </form>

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
            <DeletionReviewTable items={result.items} />
          ) : retention ? (
            <RetentionTable items={result.items} />
          ) : (
            <ArchiveTable items={result.items} />
          )}
          <nav aria-label="Seiten" className="flex items-center justify-between text-sm text-brand-muted">
            <span>
              Seite {params.page} von {totalPages} · {result.totalCount} {result.totalCount === 1 ? "Eintrag" : "Einträge"}
            </span>
            <span className="flex gap-4">
              {params.page > 1 && (
                <Link href={buildArchiveHref(params, { page: params.page - 1 })} className="font-medium text-brand-pink hover:underline">
                  Zurück
                </Link>
              )}
              {params.page < totalPages && (
                <Link href={buildArchiveHref(params, { page: params.page + 1 })} className="font-medium text-brand-pink hover:underline">
                  Weiter
                </Link>
              )}
            </span>
          </nav>
        </>
      )}
    </div>
  );
}
