import type { Metadata } from "next";
import { ArchiveListView } from "@/components/office/archive-list-view";
import {
  LOHN_ARCHIVE_PATH,
  getLohnArchiveOverview,
  listLohnArchivedApplicants,
} from "@/lib/lohn/archive-service";
import { LOHN_ARCHIVE_DETAIL_LINK } from "@/lib/office/archive-detail-link";
import { LOHN_ARCHIVE_SOURCE } from "@/lib/lohn/find-sources";
import { parseArchiveListParams } from "@/lib/office/archive-service";
import { isRetentionHandoffEnabled } from "@/lib/office/archive-settings";
import { resolveLohnUser } from "@/lib/lohn/session";

export const metadata: Metadata = {
  title: "Archiv | PowerPeople Lohn",
};

type LohnArchivePageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const INTRO =
  "Archivierte Bewerber:innen Ihres Standorts, wie im Office. Hier können Sie suchen und die Angaben einsehen; Änderungen nehmen Sie hier nicht vor.";

const DELETION_REVIEW_NOTE =
  "Löschprüfung zeigt archivierte Personen, deren Aufbewahrungsprüfung bereit ist: keine offenen Unterlagen oder Anfragen, keine aktive Sperre, kein offener Export. Das ist Prüfmaterial und keine Freigabe zur Löschung. Löschen ist noch nicht verfügbar und es wird nichts automatisch gelöscht.";

/**
 * Lohn Archiv: the same lifecycle data and presentation as the Office Archiv, branch-scoped in the database
 * from lohn_users (lohn_* wrapper RPCs). The layout decides who reaches this page; the RPCs re-resolve the
 * caller and fail closed for a non-Lohn id. Rows carry no actions here.
 */
export default async function LohnArchivePage({ searchParams }: LohnArchivePageProps) {
  const user = await resolveLohnUser();
  if (!user.valid) {
    return null;
  }
  const params = parseArchiveListParams(await searchParams);
  // Only the Löschprüfung table has a handoff column, so the setting is read only for that view.
  const [result, overview, handoffEnabled] = await Promise.all([
    listLohnArchivedApplicants(user.userId, params),
    getLohnArchiveOverview(user.userId, { search: params.search, outcome: params.outcome }),
    params.view === "deletion_review" ? isRetentionHandoffEnabled() : Promise.resolve(false),
  ]);

  return (
    <ArchiveListView
      basePath={LOHN_ARCHIVE_PATH}
      findEndpoint="/api/lohn/find"
      findSource={LOHN_ARCHIVE_SOURCE}
      detailLink={LOHN_ARCHIVE_DETAIL_LINK}
      readOnly
      handoffEnabled={handoffEnabled}
      params={params}
      result={result}
      overview={overview}
      intro={INTRO}
      deletionReviewNote={DELETION_REVIEW_NOTE}
    />
  );
}
