import Link from "next/link";
import type { Metadata } from "next";
import { Card } from "@/components/ui/card";
import { BelehrungenCards } from "@/components/office/belehrungen-cards";
import { BelehrungenAutomaticExceptions } from "@/components/office/belehrungen-automatic-exceptions";
import { BelehrungenEmployeeTable } from "@/components/office/belehrungen-employee-table";
import { BelehrungenPagination } from "@/components/office/belehrungen-pagination";
import { getOfficeBelehrungenCounts, listAutomaticInvitationExceptions, listOfficeBelehrungen } from "@/lib/office/belehrungen-service";
import {
  BELEHRUNGEN_VIEW_EMPTY_STATES,
  BELEHRUNGEN_VIEW_LABELS,
  parseBelehrungenPage,
  parseBelehrungenView,
} from "@/lib/office/belehrungen-types";
import { resolveBelehrungenSendMode } from "@/lib/belehrungen/config";
import { resolveOfficeBranch } from "@/lib/office/session";

export const metadata: Metadata = {
  title: "Belehrungen | PowerPeople Office",
};

type OfficeBelehrungenPageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

// Server Component only. layout.tsx is the single place that decides
// Office access; this resolves only the authorized user's branch (see
// resolveOfficeBranch()). `?view=` and `?page=` are never trusted raw —
// both are normalized to safe defaults first. A thrown infrastructure
// failure is deliberately left uncaught for app/office/error.tsx: a
// failed load must never render as a quiet "0 / empty" dashboard.
export default async function OfficeBelehrungenPage({ searchParams }: OfficeBelehrungenPageProps) {
  const session = await resolveOfficeBranch();
  if (!session.valid) {
    return null;
  }

  const params = await searchParams;
  const view = parseBelehrungenView(params.view);
  const page = parseBelehrungenPage(params.page);

  const [counts, list, exceptions] = await Promise.all([
    getOfficeBelehrungenCounts(session.branch),
    listOfficeBelehrungen(session.branch, view, page),
    listAutomaticInvitationExceptions(session.userId, session.branch),
  ]);

  const emptyState = BELEHRUNGEN_VIEW_EMPTY_STATES[view];

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold text-brand-charcoal">Belehrungen</h1>
        <p className="mt-1 text-sm text-brand-muted">Stand der Belehrungen exportierter Mitarbeiter.</p>
        <Link href="/office/belehrungen/zvoove-uebertragung" className="mt-1 inline-block text-sm font-medium text-brand-pink hover:text-brand-pink-hover">
          Übertragung an zvoove prüfen
        </Link>
      </div>

      <BelehrungenCards counts={counts} activeView={view} />

      <BelehrungenAutomaticExceptions exceptions={exceptions} />

      <section aria-label={BELEHRUNGEN_VIEW_LABELS[view]} className="flex flex-col gap-3">
        <h2 className="text-base font-semibold text-brand-charcoal">{BELEHRUNGEN_VIEW_LABELS[view]}</h2>
        {list.totalCount === 0 ? (
          <Card className="flex min-h-[160px] flex-col items-center justify-center gap-2 text-center">
            <h3 className="text-base font-semibold text-brand-charcoal">{emptyState.title}</h3>
            <p className="max-w-sm text-sm text-brand-muted">{emptyState.description}</p>
          </Card>
        ) : (
          <Card className="overflow-hidden p-0">
            <BelehrungenEmployeeTable view={view} items={list.items} sendMode={resolveBelehrungenSendMode()} />
            <BelehrungenPagination view={view} page={list.page} totalCount={list.totalCount} pageSize={list.pageSize} />
          </Card>
        )}
      </section>
    </div>
  );
}
