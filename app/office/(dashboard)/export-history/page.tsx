import type { Metadata } from "next";
import { Card } from "@/components/ui/card";
import { ExportHistoryTable } from "@/components/office/export-history-table";
import { ExportHistoryPagination } from "@/components/office/export-history-pagination";
import { listOfficeExportActivity, parseExportHistoryPage } from "@/lib/office/export-history-service";
import { FindScope } from "@/components/office/find-in-table";
import { resolveOfficeBranch } from "@/lib/office/session";

export const metadata: Metadata = {
  title: "Exportverlauf | PowerPeople Office",
};

type OfficeExportHistoryPageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/**
 * Global (cross-applicant) export history — ZIP exports and Zvoove
 * export attempts in one list (office_list_export_activity), the
 * dashboard-level counterpart to ExportHistoryDialog's own per-applicant
 * view on the applicant detail page. Server Component only, same posture as
 * every other Office list page: the raw `?page=` param is never
 * trusted directly — parseExportHistoryPage() normalizes it to a safe
 * default first, and a thrown infrastructure failure from
 * listOfficeExportActivity() is deliberately left uncaught so it
 * propagates to the existing app/office/error.tsx boundary.
 */
export default async function OfficeExportHistoryPage({ searchParams }: OfficeExportHistoryPageProps) {
  // layout.tsx is the single place that decides access (its own
  // verifyOfficeSession() call). This resolves only the authorized
  // user's branch — see resolveOfficeBranch()'s own comment for why a
  // page must not call verifyOfficeSession() a second time.
  const session = await resolveOfficeBranch();
  if (!session.valid) {
    return null;
  }

  const { page: rawPage } = await searchParams;
  const page = parseExportHistoryPage(rawPage);

  const result = await listOfficeExportActivity(session.branch, page);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold text-brand-charcoal">Exportverlauf</h1>
        <p className="mt-1 text-sm text-brand-muted">ZIP-Exporte und zvoove-Übertragungen über sämtliche Bewerber:innen hinweg, neueste zuerst.</p>
      </div>

      {/* result.totalCount, not result.items.length: an empty items page
          can also mean "page beyond the last one" (same distinction
          ApplicantTable's own empty state makes via hasActiveFilters) —
          only a genuinely empty history (zero exports anywhere) gets
          the dedicated empty-state card. */}
      <FindScope source="export" basePath="/office/export-history" page={result.page} placeholder="Name der Person suchen">
      {result.totalCount === 0 ? (
        <Card className="flex min-h-[160px] flex-col items-center justify-center gap-2 text-center">
          <h2 className="text-base font-semibold text-brand-charcoal">Noch kein Export erstellt</h2>
          <p className="max-w-sm text-sm text-brand-muted">
            Sobald ein Bewerber exportiert wurde, erscheint der Vorgang hier.
          </p>
        </Card>
      ) : (
        <>
          <ExportHistoryTable items={result.items} page={result.page} />
          <ExportHistoryPagination page={result.page} totalCount={result.totalCount} pageSize={result.pageSize} />
        </>
      )}
      </FindScope>
    </div>
  );
}
