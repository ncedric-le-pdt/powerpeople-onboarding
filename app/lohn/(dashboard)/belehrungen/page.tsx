import type { Metadata } from "next";
import { Card } from "@/components/ui/card";
import { BelehrungenCards } from "@/components/office/belehrungen-cards";
import { BelehrungenPagination } from "@/components/office/belehrungen-pagination";
import { BelehrungenMonitorTabs } from "@/components/belehrungen/monitor-tabs";
import { InvitationsSection, OshProblemsSection, WaitingSection } from "@/components/belehrungen/monitor-tables";
import { BelehrungenReadOnlyTable } from "@/components/belehrungen/read-only-table";
import {
  getLohnBelehrungenCounts,
  listLohnBelehrungInvitations,
  listLohnBelehrungOshProblems,
  listLohnBelehrungWaiting,
  listLohnBelehrungen,
} from "@/lib/lohn/belehrungen-service";
import { resolveLohnUser } from "@/lib/lohn/session";
import {
  BELEHRUNGEN_VIEW_EMPTY_STATES,
  LOHN_BELEHRUNGEN_PATH,
  LOHN_BELEHRUNGEN_VIEWS,
  LOHN_BELEHRUNGEN_VIEW_LABELS,
  isMonitorView,
  parseBelehrungenPage,
  parseLohnBelehrungenView,
} from "@/lib/office/belehrungen-types";

const LOHN_APPLICANT_PATH = "/lohn/belehrungen";

export const metadata: Metadata = {
  title: "Belehrungen | PowerPeople Lohn",
};

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

// Read-only counterpart of the Office Belehrungen dashboard. The page gates itself with the verified Lohn session;
// every RPC also resolves the caller's branch from lohn_users and fails closed for anyone else. There are no
// actions here: no invitations, no mapping edits, no exports. A failed summary or card list throws to
// app/lohn/error.tsx; the three monitoring tabs show an explicit error state in place.
export default async function LohnBelehrungenPage({ searchParams }: PageProps) {
  const user = await resolveLohnUser();
  if (!user.valid) {
    return null;
  }

  const params = await searchParams;
  const view = parseLohnBelehrungenView(params.view);
  const page = parseBelehrungenPage(params.page);
  const dashboardCounts = await getLohnBelehrungenCounts(user.userId);
  // Plain async helpers, not async components: the page resolves everything before returning its tree.
  const body = isMonitorView(view)
    ? await LohnMonitorView({ userId: user.userId, view, page })
    : await LohnCardView({ userId: user.userId, view, page });

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold text-brand-charcoal">Belehrungen</h1>
        <p className="mt-1 text-sm text-brand-muted">
          Stand der Belehrungen Ihres Standorts: geschickt, offen und abgegeben (nur Ansicht).
        </p>
      </div>

      <BelehrungenCards
        counts={dashboardCounts.counts}
        activeView={view}
        basePath={LOHN_BELEHRUNGEN_PATH}
        views={LOHN_BELEHRUNGEN_VIEWS}
        labels={LOHN_BELEHRUNGEN_VIEW_LABELS}
      />
      <BelehrungenMonitorTabs counts={dashboardCounts.monitor} activeView={view} basePath={LOHN_BELEHRUNGEN_PATH} />

      {body}
    </div>
  );
}

async function LohnCardView({
  userId,
  view,
  page,
}: {
  userId: string;
  view: Parameters<typeof listLohnBelehrungen>[1];
  page: number;
}) {
  const list = await listLohnBelehrungen(userId, view, page);
  const emptyState = BELEHRUNGEN_VIEW_EMPTY_STATES[view];
  return (
    <section aria-label={LOHN_BELEHRUNGEN_VIEW_LABELS[view]} className="flex flex-col gap-3">
      <h2 className="text-base font-semibold text-brand-charcoal">{LOHN_BELEHRUNGEN_VIEW_LABELS[view]}</h2>
      {list.totalCount === 0 ? (
        <Card className="flex min-h-[160px] flex-col items-center justify-center gap-2 text-center">
          <h3 className="text-base font-semibold text-brand-charcoal">{emptyState.title}</h3>
          <p className="max-w-sm text-sm text-brand-muted">{emptyState.description}</p>
        </Card>
      ) : (
        <Card className="overflow-hidden p-0">
          <BelehrungenReadOnlyTable view={view} items={list.items} detailBasePath={LOHN_APPLICANT_PATH} />
          <BelehrungenPagination
            view={view}
            page={list.page}
            totalCount={list.totalCount}
            pageSize={list.pageSize}
            basePath={LOHN_BELEHRUNGEN_PATH}
          />
        </Card>
      )}
    </section>
  );
}

async function LohnMonitorView({
  userId,
  view,
  page,
}: {
  userId: string;
  view: "einladungen" | "wartet_auf_mitarbeiter" | "osh_fehler";
  page: number;
}) {
  // Names link to the read-only Lohn Belehrungen detail page, which exists for every listed employee.
  const common = { basePath: LOHN_BELEHRUNGEN_PATH, detailBasePath: LOHN_APPLICANT_PATH } as const;
  switch (view) {
    case "einladungen":
      return <InvitationsSection {...common} view="einladungen" load={await listLohnBelehrungInvitations(userId, page)} />;
    case "wartet_auf_mitarbeiter":
      return <WaitingSection {...common} view="wartet_auf_mitarbeiter" load={await listLohnBelehrungWaiting(userId, page)} />;
    case "osh_fehler":
      return <OshProblemsSection {...common} view="osh_fehler" load={await listLohnBelehrungOshProblems(userId, page)} />;
  }
}
