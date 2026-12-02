import { Card } from "@/components/ui/card";
import { LohnReviewRows } from "@/components/lohn/lohn-review-rows";
import { LohnReviewPagination } from "@/components/lohn/lohn-review-pagination";
import { LohnNoSearchResults, LohnSearchForm } from "@/components/lohn/lohn-search-form";
import {
  listLohnReviews,
  parseLohnListPage,
  parseLohnSearch,
  type LohnReviewList,
  type LohnReviewState,
} from "@/lib/lohn/review-service";
import { FindScope } from "@/components/office/find-in-table";
import { resolveLohnUser } from "@/lib/lohn/session";

type ListedState = Exclude<LohnReviewState, "pending">;

const PAGE_COPY: Record<ListedState, { title: string; description: string; empty: string; path: string }> = {
  exported: {
    title: "Exportiert",
    description: "Von Office nach Zvoove exportiert und noch von Lohn zu prüfen, älteste zuletzt.",
    empty: "Keine Bewerber:innen zur Prüfung.",
    path: "/lohn/exported",
  },
  recent: {
    title: "Nachreichung offen",
    description: "Bereits bearbeitet, aber seitdem wurde ein Dokument hochgeladen, das Lohn noch prüfen muss. Neueste zuerst.",
    empty: "Keine hochgeladenen Dokumente zur Prüfung.",
    path: "/lohn/recent",
  },
  completed: {
    title: "Erledigt",
    description: "Von Lohn geprüft und als erledigt markiert, zuletzt erledigte zuerst.",
    empty: "Noch keine erledigten Bewerber:innen.",
    path: "/lohn/completed",
  },
};

type LohnReviewListPageProps = {
  state: ListedState;
  rawPage: string | string[] | undefined;
  rawSearch?: string | string[] | undefined;
};

/** Shared server component behind /lohn/exported, /lohn/recent and /lohn/completed. */
export async function LohnReviewListPage({ state, rawPage, rawSearch }: LohnReviewListPageProps) {
  // This page gates itself (a layout redirect does not stop it rendering);
  // the RPC also resolves the caller's branch from lohn_users.
  const user = await resolveLohnUser();
  if (!user.valid) {
    return null;
  }

  const search = parseLohnSearch(rawSearch);
  const result = await listLohnReviews(user.userId, state, parseLohnListPage(rawPage), undefined, search);

  return <LohnReviewListView state={state} result={result} search={search} />;
}

export function LohnReviewListView({
  state,
  result,
  search,
}: {
  state: ListedState;
  result: LohnReviewList;
  search: string | null;
}) {
  const copy = PAGE_COPY[state];

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold text-brand-charcoal">{copy.title}</h1>
        <p className="mt-1 text-sm text-brand-muted">{copy.description}</p>
      </div>

      <LohnSearchForm basePath={copy.path} search={search} />

      {search ? (
        <p className="text-sm text-brand-muted" data-testid="lohn-search-total">
          {result.totalCount} Treffer
        </p>
      ) : null}

      <FindScope
        source={`lohn-${state}`}
        endpoint="/api/lohn/find"
        basePath={copy.path}
        page={result.page}
        params={search ? { search } : {}}
        placeholder="In der Liste finden (Name oder Personalnummer)"
      >
      {result.totalCount === 0 ? (
        <Card className="flex min-h-[120px] flex-col items-center justify-center p-6 text-center text-sm text-brand-muted">
          {search ? <LohnNoSearchResults basePath={copy.path} search={search} /> : copy.empty}
        </Card>
      ) : (
        <Card className="flex flex-col p-0">
          <div className="flex flex-col divide-y divide-brand-border">
            <LohnReviewRows items={result.items} />
          </div>
          <LohnReviewPagination
            basePath={copy.path}
            page={result.page}
            totalCount={result.totalCount}
            pageSize={result.pageSize}
            search={search}
          />
        </Card>
      )}
      </FindScope>
    </div>
  );
}
