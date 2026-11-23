import type { Metadata } from "next";
import { Card } from "@/components/ui/card";
import { DocumentReminderHistoryTable } from "@/components/office/document-reminder-history-table";
import { DocumentReminderHistoryPagination } from "@/components/office/document-reminder-history-pagination";
import { listOfficeDocumentReminderHistory, parseDocumentReminderHistoryPage } from "@/lib/office/document-reminder-service";
import { FindScope } from "@/components/office/find-in-table";
import { resolveOfficeBranch } from "@/lib/office/session";

export const metadata: Metadata = {
  title: "Kommunikationsverlauf | PowerPeople Office",
};

type OfficeCommunicationHistoryPageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/**
 * Global (cross-applicant) reminder/Nachreichung history — the
 * dashboard-level counterpart to DocumentReminderHistoryDialog's own
 * per-applicant view on the applicant detail page (which stays exactly
 * as it was; this is an addition, not a replacement), mirroring
 * OfficeExportHistoryPage's own architecture exactly. Server Component
 * only, same posture as every other Office list page: the raw `?page=`
 * param is never trusted directly — parseDocumentReminderHistoryPage()
 * normalizes it to a safe default first, and a thrown infrastructure
 * failure from listOfficeDocumentReminderHistory() is deliberately left
 * uncaught so it propagates to the existing app/office/error.tsx
 * boundary.
 */
export default async function OfficeCommunicationHistoryPage({ searchParams }: OfficeCommunicationHistoryPageProps) {
  // layout.tsx is the single place that decides access (its own
  // verifyOfficeSession() call). This resolves only the authorized
  // user's branch — see resolveOfficeBranch()'s own comment for why a
  // page must not call verifyOfficeSession() a second time.
  const session = await resolveOfficeBranch();
  if (!session.valid) {
    return null;
  }

  const { page: rawPage } = await searchParams;
  const page = parseDocumentReminderHistoryPage(rawPage);

  const result = await listOfficeDocumentReminderHistory(session.branch, page);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold text-brand-charcoal">Kommunikationsverlauf</h1>
        <p className="mt-1 text-sm text-brand-muted">
          Alle automatischen Erinnerungen, Nachreichungsanfragen und Einladungs-Erinnerungen über sämtliche Bewerber:innen hinweg, neueste
          zuerst.
        </p>
      </div>

      {/* result.totalCount, not result.items.length: an empty items page
          can also mean "page beyond the last one" (same distinction
          ExportHistoryPage's own empty state makes) — only a genuinely
          empty history (zero reminders ever sent) gets the dedicated
          empty-state card. */}
      <FindScope source="communication" basePath="/office/communication-history" page={result.page} placeholder="Name der Person suchen">
      {result.totalCount === 0 ? (
        <Card className="flex min-h-[160px] flex-col items-center justify-center gap-2 text-center">
          <h2 className="text-base font-semibold text-brand-charcoal">Noch keine Erinnerung oder Nachreichung</h2>
          <p className="max-w-sm text-sm text-brand-muted">
            Sobald eine automatische Erinnerung oder eine Nachreichung angefordert wurde, erscheint der Vorgang hier.
          </p>
        </Card>
      ) : (
        <>
          <DocumentReminderHistoryTable items={result.items} page={result.page} />
          <DocumentReminderHistoryPagination page={result.page} totalCount={result.totalCount} pageSize={result.pageSize} />
        </>
      )}
      </FindScope>
    </div>
  );
}
