import type { Metadata } from "next";
import { Card } from "@/components/ui/card";
import { InvitationFilters } from "@/components/office/invitation-filters";
import { InvitationNoticeBanner, InvitationNoticeProvider } from "@/components/office/invitation-notice";
import { InvitationPagination } from "@/components/office/invitation-pagination";
import { InvitationTable } from "@/components/office/invitation-table";
import { listOfficeInvitations } from "@/lib/office/invitations-service";
import { parseOfficeInvitationListParams } from "@/lib/office/invitation-list-params";
import { FindScope } from "@/components/office/find-in-table";
import { resolveOfficeBranch } from "@/lib/office/session";

export const metadata: Metadata = {
  title: "Einladungen | PowerPeople Office",
};

type OfficeInvitationsPageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/**
 * Einladungen: what happened between a Zvoove candidate, its import into
 * PowerPeople, the invitation email and the applicant's onboarding —
 * branch-scoped, newest candidate first. Same posture as every other
 * Office list page: layout.tsx decides access, raw search params are
 * normalized before reaching the RPC, and an infrastructure failure
 * propagates to app/office/error.tsx.
 */
export default async function OfficeInvitationsPage({ searchParams }: OfficeInvitationsPageProps) {
  const session = await resolveOfficeBranch();
  if (!session.valid) {
    return null;
  }

  const params = parseOfficeInvitationListParams(await searchParams);
  const result = await listOfficeInvitations(session.branch, params);
  const hasActiveFilters = params.search !== null || params.category !== null || params.view !== "active";

  return (
    <InvitationNoticeProvider>
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold text-brand-charcoal">Einladungen</h1>
        <p className="mt-1 text-sm text-brand-muted">
          Aus zvoove übernommene Kandidat:innen, ihr Import, die Einladungs-E-Mail und der Onboarding-Stand – neueste zuerst.
        </p>
      </div>

      <InvitationNoticeBanner />

      <InvitationFilters key={`${params.search ?? ""}|${params.category ?? ""}|${params.view}`} current={params} />

      <FindScope
        source="invitations"
        basePath="/office/invitations"
        page={params.page}
        params={{
          ...(params.search ? { q: params.search } : {}),
          ...(params.category ? { category: params.category } : {}),
          ...(params.view !== "active" ? { view: params.view } : {}),
        }}
        placeholder="In der Liste finden (Name, E-Mail, Personalnr. oder zvoove-ID)"
      >
      {result.totalCount === 0 ? (
        <Card className="flex min-h-[160px] flex-col items-center justify-center gap-2 text-center">
          <h2 className="text-base font-semibold text-brand-charcoal">
            {hasActiveFilters ? "Keine Treffer" : "Noch keine Kandidat:innen aus zvoove"}
          </h2>
          <p className="max-w-sm text-sm text-brand-muted">
            {hasActiveFilters
              ? "Für diese Suche bzw. diese Auswahl gibt es keine Einträge."
              : "Sobald Kandidat:innen aus zvoove übernommen werden, erscheinen sie hier. Als „nicht erforderlich“ markierte Einträge finden Sie unter „Anzeige“."}
          </p>
        </Card>
      ) : (
        <>
          <InvitationTable items={result.items} />
          <InvitationPagination current={params} totalCount={result.totalCount} pageSize={result.pageSize} />
        </>
      )}
      </FindScope>
    </div>
    </InvitationNoticeProvider>
  );
}
