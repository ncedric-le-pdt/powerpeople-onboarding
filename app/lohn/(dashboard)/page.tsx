import type { Metadata } from "next";
import Link from "next/link";
import { Card } from "@/components/ui/card";
import { LohnKpiCards } from "@/components/lohn/lohn-kpi-cards";
import { LohnSearchForm } from "@/components/lohn/lohn-search-form";
import { LohnReviewRows } from "@/components/lohn/lohn-review-rows";
import { DashboardSection } from "@/components/office/dashboard-section";
import {
  getLohnReviewCounts,
  listLohnReviews,
  LOHN_DASHBOARD_LIST_SIZE,
  parseLohnSearch,
} from "@/lib/lohn/review-service";
import { FindScope } from "@/components/office/find-in-table";
import { resolveLohnUser } from "@/lib/lohn/session";

export const metadata: Metadata = {
  title: "Lohn Dashboard | PowerPeople",
};

// Server Component only. Counts and both lists come from branch-scoped
// lohn_* RPCs; a failed load throws to app/lohn/error.tsx instead of
// rendering as quiet zeros.
type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function LohnDashboardPage({ searchParams }: PageProps) {
  const user = await resolveLohnUser();
  if (!user.valid) {
    return null;
  }

  const search = parseLohnSearch((await searchParams).search);
  const [counts, exported, completed] = await Promise.all([
    getLohnReviewCounts(user.userId),
    listLohnReviews(user.userId, "exported", 1, LOHN_DASHBOARD_LIST_SIZE, search),
    listLohnReviews(user.userId, "completed", 1, LOHN_DASHBOARD_LIST_SIZE, search),
  ]);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold text-brand-charcoal">Lohn Dashboard</h1>
        <p className="mt-1 text-sm text-brand-muted">
          Prüfen Sie die nach Zvoove exportierten Daten und Dokumente.
        </p>
      </div>

      <LohnKpiCards counts={counts} />

      <LohnSearchForm basePath="/lohn" search={search} />

      <FindScope source="lohn-dashboard" endpoint="/api/lohn/find" basePath="/lohn" page={1} params={search ? { search } : {}} placeholder="In den angezeigten Listen finden">
      <DashboardSection
        title="Exportiert"
        emptyMessage={search ? `Keine Treffer für „${search}“.` : "Keine Bewerber:innen zur Prüfung."}
        isEmpty={exported.items.length === 0}
      >
        <LohnReviewRows items={exported.items} />
      </DashboardSection>

      <DashboardSection
        title="Erledigt"
        emptyMessage={search ? `Keine Treffer für „${search}“.` : "Noch keine erledigten Bewerber:innen."}
        isEmpty={completed.items.length === 0}
      >
        <LohnReviewRows items={completed.items} />
      </DashboardSection>
      </FindScope>
      {counts.recent > 0 && (
        <Card className="p-4 text-sm text-brand-charcoal sm:p-5">
          {counts.recent === 1
            ? "Bei 1 bereits bearbeiteten Bewerber:in wurde seitdem ein Dokument hochgeladen, das Lohn noch prüfen muss."
            : `Bei ${counts.recent} bereits bearbeiteten Bewerber:innen wurde seitdem ein Dokument hochgeladen, das Lohn noch prüfen muss.`}{" "}
          <Link href="/lohn/recent" className="font-semibold text-brand-pink underline-offset-2 hover:underline">
            Zu „Nachreichung offen“
          </Link>
        </Card>
      )}
    </div>
  );
}
