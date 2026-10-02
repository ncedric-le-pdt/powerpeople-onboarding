import { Card } from "@/components/ui/card";
import { LohnReviewRows } from "@/components/lohn/lohn-review-rows";
import { LohnReviewPagination } from "@/components/lohn/lohn-review-pagination";
import { listLohnReviews, parseLohnListPage, type LohnReviewState } from "@/lib/lohn/review-service";
import { resolveLohnUser } from "@/lib/lohn/session";

const PAGE_COPY: Record<LohnReviewState, { title: string; description: string; empty: string; path: string }> = {
  exported: {
    title: "Exportiert",
    description: "Von Office nach Zvoove exportiert und noch von Lohn zu prüfen, älteste zuletzt.",
    empty: "Keine Bewerber:innen zur Prüfung.",
    path: "/lohn/exported",
  },
  recent: {
    title: "Zuletzt",
    description:
      "Bereits erledigt, aber seitdem wurde ein weiteres Dokument nach Zvoove exportiert. Neueste Aktivität zuerst.",
    empty: "Keine neuen Exporte seit der letzten Erledigung.",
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
  state: LohnReviewState;
  rawPage: string | string[] | undefined;
};

/** Shared server component behind /lohn/exported, /lohn/recent and /lohn/completed. */
export async function LohnReviewListPage({ state, rawPage }: LohnReviewListPageProps) {
  // The layout decides who reaches this page; the RPC re-resolves the
  // caller's branch from lohn_users and fails closed for a non-Lohn id.
  const user = await resolveLohnUser();
  if (!user.valid) {
    return null;
  }

  const copy = PAGE_COPY[state];
  const result = await listLohnReviews(user.userId, state, parseLohnListPage(rawPage));

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold text-brand-charcoal">{copy.title}</h1>
        <p className="mt-1 text-sm text-brand-muted">{copy.description}</p>
      </div>

      {result.totalCount === 0 ? (
        <Card className="flex min-h-[120px] items-center justify-center p-6 text-center text-sm text-brand-muted">
          {copy.empty}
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
          />
        </Card>
      )}
    </div>
  );
}
