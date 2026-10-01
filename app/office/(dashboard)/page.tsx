import type { Metadata } from "next";
import { DashboardKpiCards } from "@/components/office/dashboard-kpi-cards";
import { DashboardRecentSubmittedSection } from "@/components/office/dashboard-recent-submitted-section";
import { DashboardExportReadySection } from "@/components/office/dashboard-export-ready-section";
import { DashboardExportedSection } from "@/components/office/dashboard-exported-section";
import { DashboardDocumentUpdatesSection } from "@/components/office/dashboard-document-updates-section";
import { getOfficeDashboardSummary, getOfficeDocumentUpdateQueue } from "@/lib/office/dashboard-service";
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
// Layout: three KPI cards, the Aktualisierung queue, then three full-width stacked sections
// (Neu eingereicht -> Exportbereit -> Exportiert) — the same single-
// column stacking the dashboard already used, kept unchanged rather
// than introducing a new grid for this ticket.
export default async function OfficeDashboardPage() {
  // layout.tsx is the single place that decides access (its own
  // verifyOfficeSession() call). This resolves only the authorized
  // user's branch — see resolveOfficeBranch()'s own comment for why a
  // page must not call verifyOfficeSession() a second time.
  const session = await resolveOfficeBranch();
  if (!session.valid) {
    return null;
  }

  const [summary, documentUpdates] = await Promise.all([
    getOfficeDashboardSummary(session.branch),
    getOfficeDocumentUpdateQueue(session.branch),
  ]);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold text-brand-charcoal">Office Dashboard</h1>
        <p className="mt-1 text-sm text-brand-muted">Woran sollte gerade gearbeitet werden?</p>
      </div>

      <DashboardKpiCards counts={summary.counts} aktualisierungCount={documentUpdates.length} />
      <DashboardDocumentUpdatesSection items={documentUpdates} />
      <DashboardRecentSubmittedSection items={summary.recentlySubmitted} />
      <DashboardExportReadySection items={summary.exportReadyApplicants} />
      <DashboardExportedSection items={summary.exportedApplicants} />
    </div>
  );
}
