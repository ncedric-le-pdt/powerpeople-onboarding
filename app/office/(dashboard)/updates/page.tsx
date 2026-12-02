import type { Metadata } from "next";
import { DocumentUpdatesList } from "@/components/office/document-updates-list";
import { FindScope } from "@/components/office/find-in-table";
import { ExportHistoryPagination } from "@/components/office/export-history-pagination";
import { getOfficeDocumentUpdateQueue } from "@/lib/office/dashboard-service";
import { parseExportHistoryPage } from "@/lib/office/export-history-service";
import { resolveOfficeBranch } from "@/lib/office/session";
import { canResolveDocumentRequirements } from "@/lib/office/branch-context";

export const metadata: Metadata = {
  title: "Nachreichung offen | PowerPeople Office",
};

const PAGE_SIZE = 25;

type OfficeUpdatesPageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/**
 * The Aktualisierung work queue: applicants whose documents are in
 * Nachreichung or were re-submitted for review. Same data path as the
 * dashboard's Aktualisierung count (office_get_document_update_queue via
 * getOfficeDocumentUpdateQueue, branch from the Office session); the
 * database already returns it in review-first order, so this page only
 * slices that order into pages. `?page=` is normalized, never trusted.
 */
export default async function OfficeUpdatesPage({ searchParams }: OfficeUpdatesPageProps) {
  const session = await resolveOfficeBranch();
  if (!session.valid) {
    return null;
  }

  const { page: rawPage } = await searchParams;
  const requested = parseExportHistoryPage(rawPage);

  const queue = await getOfficeDocumentUpdateQueue(session.branch);
  const totalPages = Math.max(1, Math.ceil(queue.length / PAGE_SIZE));
  const page = Math.min(requested, totalPages);
  const items = queue.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold text-brand-charcoal">Nachreichung offen</h1>
        <p className="mt-1 text-sm text-brand-muted">
          Bewerber:innen mit Dokumenten in Nachreichung, zur Prüfung nachgereichten Dokumenten oder Antworten auf Informationsanfragen. Auch archivierte Personen erscheinen hier, solange etwas offen ist.
        </p>
      </div>

      <FindScope source="updates" basePath="/office/updates" page={page} placeholder="Name der Person suchen">
        <div className="flex flex-col">
          <DocumentUpdatesList
            items={items}
            page={page}
            canResolveDocuments={canResolveDocumentRequirements(session.role)}
          />
          {queue.length > 0 ? (
            <ExportHistoryPagination page={page} totalCount={queue.length} pageSize={PAGE_SIZE} basePath="/office/updates" />
          ) : null}
        </div>
      </FindScope>
    </div>
  );
}
