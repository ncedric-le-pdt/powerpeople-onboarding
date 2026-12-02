import Link from "next/link";
import type { Metadata } from "next";
import { Card } from "@/components/ui/card";
import { BelehrungenCards } from "@/components/office/belehrungen-cards";
import { BelehrungenAutomaticExceptions } from "@/components/office/belehrungen-automatic-exceptions";
import { BelehrungenEmployeeTable } from "@/components/office/belehrungen-employee-table";
import { BelehrungenPagination } from "@/components/office/belehrungen-pagination";
import { BelehrungenMonitorTabs } from "@/components/belehrungen/monitor-tabs";
import { canResolveTransferErrors } from "@/lib/office/branch-context";
import { InvitationsSection, OshProblemsSection, WaitingSection } from "@/components/belehrungen/monitor-tables";
import {
  getOfficeBelehrungenCounts,
  listAutomaticInvitationExceptions,
  listOfficeBelehrungInvitations,
  listOfficeBelehrungOshProblems,
  listOfficeBelehrungWaiting,
  listOfficeBelehrungen,
} from "@/lib/office/belehrungen-service";
import {
  BELEHRUNGEN_VIEW_EMPTY_STATES,
  BELEHRUNGEN_VIEW_LABELS,
  OFFICE_BELEHRUNGEN_PATH,
  isMonitorView,
  parseOfficeBelehrungenView,
  OFFICE_BELEHRUNGEN_VIEWS,
  LOHN_BELEHRUNGEN_VIEW_LABELS,
  parseBelehrungenPage,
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
// failure of the summary or a card list is deliberately left uncaught for
// app/office/error.tsx: a failed load must never render as a quiet
// "0 / empty" dashboard. The three monitoring tabs (Einladungen, Wartet
// auf Mitarbeiter Status, Übertragungsfehler) are read-only and show an explicit error
// state in place when their own loader fails.
export default async function OfficeBelehrungenPage({ searchParams }: OfficeBelehrungenPageProps) {
  const session = await resolveOfficeBranch();
  if (!session.valid) {
    return null;
  }

  const params = await searchParams;
  const view = parseOfficeBelehrungenView(params.view);
  const page = parseBelehrungenPage(params.page);

  const [dashboardCounts, exceptions] = await Promise.all([
    getOfficeBelehrungenCounts(session.branch),
    listAutomaticInvitationExceptions(session.userId, session.branch),
  ]);

  // Plain async helpers, not async components: the page resolves everything before returning its tree.
  const body = isMonitorView(view)
    ? await MonitorView({ branch: session.branch, view, page, canResolve: canResolveTransferErrors(session.role) })
    : await CardView({ branch: session.branch, view, page });

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold text-brand-charcoal">Belehrungen</h1>
        <p className="mt-1 text-sm text-brand-muted">Stand der Belehrungen exportierter Mitarbeiter.</p>
        <Link href="/office/belehrungen/zvoove-uebertragung" className="mt-1 inline-block text-sm font-medium text-brand-pink hover:text-brand-pink-hover">
          Übertragung an zvoove prüfen
        </Link>
      </div>

      <BelehrungenCards counts={dashboardCounts.counts} activeView={view} views={OFFICE_BELEHRUNGEN_VIEWS} labels={LOHN_BELEHRUNGEN_VIEW_LABELS} />
      <BelehrungenMonitorTabs counts={dashboardCounts.monitor} activeView={view} basePath={OFFICE_BELEHRUNGEN_PATH} />

      <BelehrungenAutomaticExceptions exceptions={exceptions} />

      {body}
    </div>
  );
}

async function CardView({
  branch,
  view,
  page,
}: {
  branch: Parameters<typeof listOfficeBelehrungen>[0];
  view: Parameters<typeof listOfficeBelehrungen>[1];
  page: number;
}) {
  const list = await listOfficeBelehrungen(branch, view, page);
  const emptyState = BELEHRUNGEN_VIEW_EMPTY_STATES[view];

  return (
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
  );
}

async function MonitorView({
  branch,
  view,
  page,
  canResolve,
}: {
  branch: Parameters<typeof listOfficeBelehrungen>[0];
  view: "einladungen" | "wartet_auf_mitarbeiter" | "osh_fehler";
  page: number;
  canResolve: boolean;
}) {
  const common = { basePath: OFFICE_BELEHRUNGEN_PATH, detailBasePath: OFFICE_BELEHRUNGEN_PATH, view } as const;
  switch (view) {
    case "einladungen":
      return <InvitationsSection {...common} view="einladungen" load={await listOfficeBelehrungInvitations(branch, page)} />;
    case "wartet_auf_mitarbeiter":
      return <WaitingSection {...common} view="wartet_auf_mitarbeiter" load={await listOfficeBelehrungWaiting(branch, page)} />;
    case "osh_fehler":
      return <OshProblemsSection {...common} view="osh_fehler" canResolve={canResolve} load={await listOfficeBelehrungOshProblems(branch, page)} />;
  }
}
