import type { Metadata } from "next";
import Link from "next/link";
import { Card } from "@/components/ui/card";
import { ApplicantFilters } from "@/components/office/applicant-filters";
import { ApplicantBatchExportPanel } from "@/components/office/applicant-batch-export-panel";
import { ApplicantPagination } from "@/components/office/applicant-pagination";
import {
  buildApplicantListHref,
  isOutcomeView,
  parseApplicantListParams,
  type RawApplicantListSearchParams,
} from "@/lib/office/applicant-list-params";
import { listOfficeApplicants } from "@/lib/office/applicants-list-service";
import { FindScope } from "@/components/office/find-in-table";
import { resolveOfficeBranch } from "@/lib/office/session";

export const metadata: Metadata = {
  title: "Bewerber:innen | PowerPeople Office",
};

type OfficeApplicantsPageProps = {
  searchParams: Promise<RawApplicantListSearchParams>;
};

// Server Component only — no client-side data fetching anywhere on this
// route. Raw URL search params are never trusted directly:
// parseApplicantListParams() normalizes them to safe defaults before
// listOfficeApplicants() (Ticket 5.13.2A, unchanged here) ever sees
// them, so a malformed/tampered URL degrades gracefully in the UI
// instead of reaching the RPC as an invalid parameter. A thrown
// infrastructure failure from listOfficeApplicants() is deliberately
// not caught here — it propagates to the existing app/office/error.tsx
// boundary, exactly like verifyOfficeSession()'s own thrown errors do;
// this route never converts a failure into an empty-looking result.
export default async function OfficeApplicantsPage({ searchParams }: OfficeApplicantsPageProps) {
  // layout.tsx is the single place that decides access (its own
  // verifyOfficeSession() call). This resolves only the authorized
  // user's branch, never a client-supplied one — see
  // resolveOfficeBranch()'s own comment for why a page must not call
  // verifyOfficeSession() a second time. If verification fails,
  // layout.tsx has already redirected instead of rendering this page,
  // so this branch is unreachable in practice.
  const session = await resolveOfficeBranch();
  if (!session.valid) {
    return null;
  }

  const params = parseApplicantListParams(await searchParams);

  const result = await listOfficeApplicants(session.branch, {
    search: params.search,
    status: params.status,
    currentStatus: params.currentStatus,
    workflowStatus: params.workflowStatus,
    operationalView: params.view ?? "active",
    page: params.page,
    sortBy: params.sortBy,
    sortDir: params.sortDir,
  });

  const closedView = params.view !== undefined && params.view !== "active";
  const hasActiveFilters =
    isOutcomeView(params.view) ||
    params.search !== null ||
    params.status !== null ||
    params.currentStatus !== null ||
    params.workflowStatus !== null;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-brand-charcoal">Bewerber:innen</h1>
          <p className="mt-1 text-sm text-brand-muted">
            {params.view === "history"
              ? "Verlauf: als „Nicht angetreten“ oder „Manuell erledigt“ markierte Bewerber:innen."
              : params.view === "nicht_angetreten"
                ? "Status „Nicht angetreten“: abgeschlossene Bewerber:innen, die nicht angetreten sind. Nach der Haltefrist werden sie automatisch archiviert."
                : params.view === "manuell_erledigt"
                  ? "Status „Manuell erledigt“: Bewerber:innen, deren Onboarding das Büro manuell abgeschlossen hat. Nach der Haltefrist werden sie automatisch archiviert."
                  : "Übersicht aller Bewerber:innen im Onboarding-Prozess."}
          </p>
        </div>
        <Link
          href={buildApplicantListHref(params, { status: null, view: closedView ? "active" : "history", page: 1 })}
          className="shrink-0 text-sm font-medium text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
        >
          {closedView ? "Zu aktiven Bewerber:innen" : "Verlauf"}
        </Link>
      </div>

      <ApplicantFilters current={params} />

      <FindScope
        source="applicants"
        basePath="/office/applicants"
        page={params.page}
        params={{
          ...(params.search ? { search: params.search } : {}),
          ...(isOutcomeView(params.view) ? { status: params.view } : params.status ? { status: params.status } : {}),
          ...(params.currentStatus ? { currentStatus: params.currentStatus } : {}),
          ...(params.workflowStatus ? { workflowStatus: params.workflowStatus.join(",") } : {}),
          ...(params.sortBy !== "last_activity" ? { sort: params.sortBy } : {}),
          ...(params.sortDir !== "desc" ? { dir: params.sortDir } : {}),
          ...(params.view === "history" ? { ansicht: "verlauf" } : {}),
        }}
        placeholder="In der Liste finden (Name, E-Mail, Personalnummer)"
      >

      {result.items.length === 0 ? (
        <Card className="flex min-h-[160px] flex-col items-center justify-center gap-2 text-center">
          {hasActiveFilters ? (
            <>
              <h2 className="text-base font-semibold text-brand-charcoal">Keine Ergebnisse</h2>
              <p className="max-w-sm text-sm text-brand-muted">
                Keine Bewerber:innen entsprechen der aktuellen Suche oder den ausgewählten Filtern.
              </p>
            </>
          ) : (
            <>
              <h2 className="text-base font-semibold text-brand-charcoal">Noch keine Bewerber:innen</h2>
              <p className="max-w-sm text-sm text-brand-muted">
                Es sind derzeit keine Bewerber:innen im Onboarding-Prozess vorhanden.
              </p>
            </>
          )}
        </Card>
      ) : (
        <>
          {/* key forces a fresh selection on every filter/sort/page change (Part A §7/§8) — see ApplicantBatchExportPanel's own comment. */}
          <ApplicantBatchExportPanel key={buildApplicantListHref(params, {})} items={result.items} params={params} />
          <ApplicantPagination current={params} totalCount={result.totalCount} pageSize={result.pageSize} />
        </>
      )}
      </FindScope>
    </div>
  );
}
