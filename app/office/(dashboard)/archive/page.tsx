import type { Metadata } from "next";
import { ArchiveListView } from "@/components/office/archive-list-view";
import {
  OFFICE_ARCHIVE_PATH,
  getArchiveOverview,
  listArchivedApplicants,
  parseArchiveListParams,
} from "@/lib/office/archive-service";
import { isRetentionHandoffEnabled } from "@/lib/office/archive-settings";
import { resolveOfficeBranch } from "@/lib/office/session";

export const metadata: Metadata = {
  title: "Archiv | PowerPeople Office",
};

type OfficeArchivePageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const INTRO =
  "Archivierte Bewerber:innen. Alle Daten bleiben erhalten; „Wiederherstellen“ bringt eine Person zurück in die Office-Ansichten.";

const DELETION_REVIEW_NOTE =
  "Löschprüfung zeigt archivierte Personen, deren Aufbewahrungsprüfung bereit ist: keine offenen Unterlagen oder Anfragen, keine aktive Sperre, kein offener Export. Das ist Prüfmaterial und keine Freigabe zur Löschung. Die Auswahl dient nur der Vorbereitung; Löschen ist noch nicht verfügbar und es wird nichts automatisch gelöscht.";

/**
 * Archiv: applicants that left the active Office views. Server component;
 * search and the outcome filter are plain GET parameters, normalized by
 * parseArchiveListParams, and the list RPC is branch-scoped in the database.
 * The presentation is shared with the Lohn Archiv (ArchiveListView).
 */
export default async function OfficeArchivePage({ searchParams }: OfficeArchivePageProps) {
  const session = await resolveOfficeBranch();
  if (!session.valid) {
    return null;
  }
  const params = parseArchiveListParams(await searchParams);
  // Boxes and table read the same database scope, so a box always equals the rows of its table.
  // Only the Löschprüfung table has a handoff column, so the setting is read only for that view.
  const [result, overview, handoffEnabled] = await Promise.all([
    listArchivedApplicants(session.branch, params),
    getArchiveOverview(session.branch, { search: params.search, outcome: params.outcome }),
    params.view === "deletion_review" ? isRetentionHandoffEnabled() : Promise.resolve(false),
  ]);

  return (
    <ArchiveListView
      basePath={OFFICE_ARCHIVE_PATH}
      handoffEnabled={handoffEnabled}
      params={params}
      result={result}
      overview={overview}
      intro={INTRO}
      deletionReviewNote={DELETION_REVIEW_NOTE}
    />
  );
}
