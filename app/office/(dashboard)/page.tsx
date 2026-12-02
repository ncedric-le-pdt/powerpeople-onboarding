import type { Metadata } from "next";
import Link from "next/link";
import { DashboardKpiCards } from "@/components/office/dashboard-kpi-cards";
import { DashboardNewSection } from "@/components/office/dashboard-new-section";
import { DashboardExportReadySection } from "@/components/office/dashboard-export-ready-section";
import {
  getOfficeDashboardSummary,
  getOfficeDocumentUpdateQueue,
  listOfficeDashboardNewApplicants,
} from "@/lib/office/dashboard-service";
import { loadOperationalStates, operationalStateOrDefault } from "@/lib/office/operational-outcome-service";
import { resolveOfficeBranch } from "@/lib/office/session";

export const metadata: Metadata = {
  title: "Office Dashboard | PowerPeople",
};

// Server Component only, no client-side data fetching or aggregation —
// getOfficeDashboardSummary() is the sole data path, backed by the
// single office_get_dashboard_summary RPC. A thrown infrastructure
// failure is deliberately not caught here — it propagates to the
// existing app/office/error.tsx boundary, exactly like every other
// Office route; a failed load must never render as a dashboard with
// quiet zero counts (see that function's own comment). Valid zero
// counts, by contrast, are normal data and render exactly like any
// other count.
//
// Layout: three KPI cards (Neu / Nachreichung offen / Exportbereit —
// Nachreichung offen opens the dedicated /office/updates queue, the dashboard
// stays a summary), then two full-width stacked sections (Neu eingereicht ->
// Exportbereit). Each section holds only applicants of its own status.
// A completed stage no longer keeps the applicant in its active queue: once
// the full Zvoove export succeeded the applicant leaves Exportbereit (the
// workflow moves to "exported" in the same transaction) and the former
// "Zuletzt exportiert" list is gone; the export history, the applicant list
// and search still show every export.
export default async function OfficeDashboardPage() {
  // layout.tsx is the single place that decides access (its own
  // verifyOfficeSession() call). This resolves only the authorized
  // user's branch — see resolveOfficeBranch()'s own comment for why a
  // page must not call verifyOfficeSession() a second time.
  const session = await resolveOfficeBranch();
  if (!session.valid) {
    return null;
  }

  const [summary, newApplicants, documentUpdates] = await Promise.all([
    getOfficeDashboardSummary(session.branch),
    listOfficeDashboardNewApplicants(session.branch),
    getOfficeDocumentUpdateQueue(session.branch),
  ]);

  // Eligibility of the outcome actions comes from PostgreSQL, exactly as in the applicant list.
  const states = await loadOperationalStates(
    [...newApplicants, ...summary.exportReadyApplicants].map((i) => i.applicantId),
    session.branch,
  );
  const actions = Object.fromEntries(
    [...states.keys()].map((id) => {
      const state = operationalStateOrDefault(states, id);
      return [id, { canMarkNichtAngetreten: state.canMarkNichtAngetreten, canMarkManuellErledigt: state.canMarkManuellErledigt }];
    }),
  );

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold text-brand-charcoal">Office Dashboard</h1>
        <p className="mt-1 text-sm text-brand-muted">Woran sollte gerade gearbeitet werden?</p>
      </div>

      <DashboardKpiCards counts={summary.counts} aktualisierungCount={documentUpdates.length} />
      <DashboardNewSection items={newApplicants} actions={actions} />
      <DashboardExportReadySection items={summary.exportReadyApplicants} actions={actions} />
      {/* Concluded applicants are not active work: no counters here, only a way to find them. */}
      <nav aria-label="Abgeschlossene Bewerber:innen" className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-brand-muted" data-testid="dashboard-closed-links">
        <span>Abgeschlossen:</span>
        <Link href="/office/applicants?status=nicht_angetreten" className="font-medium text-brand-pink hover:underline">
          Nicht angetreten
        </Link>
        <Link href="/office/applicants?status=manuell_erledigt" className="font-medium text-brand-pink hover:underline">
          Manuell erledigt
        </Link>
      </nav>
    </div>
  );
}
