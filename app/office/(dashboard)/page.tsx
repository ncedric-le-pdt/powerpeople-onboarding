import type { Metadata } from "next";
import { DashboardKpiCards } from "@/components/office/dashboard-kpi-cards";
import { DashboardAttentionSection } from "@/components/office/dashboard-attention-section";
import { DashboardRecentSubmittedSection } from "@/components/office/dashboard-recent-submitted-section";
import { DashboardExportReadySection } from "@/components/office/dashboard-export-ready-section";
import { getOfficeDashboardSummary } from "@/lib/office/dashboard-service";

export const metadata: Metadata = {
  title: "Office Dashboard | PowerPeople",
};

// Server Component only, no client-side data fetching or aggregation
// (Ticket 5.13.5 §7/§14) — getOfficeDashboardSummary() is the sole data
// path, backed by the single office_get_dashboard_summary RPC. A thrown
// infrastructure failure is deliberately not caught here — it
// propagates to the existing app/office/error.tsx boundary, exactly
// like every other Office route; a failed load must never render as a
// dashboard with quiet zero counts (see that function's own comment).
// Valid zero counts, by contrast, are normal data and render exactly
// like any other count.
export default async function OfficeDashboardPage() {
  const summary = await getOfficeDashboardSummary();

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold text-brand-charcoal">Office Dashboard</h1>
        <p className="mt-1 text-sm text-brand-muted">Woran sollte gerade gearbeitet werden?</p>
      </div>

      <DashboardKpiCards counts={summary.counts} />
      <DashboardAttentionSection items={summary.attentionItems} />
      <DashboardRecentSubmittedSection items={summary.recentlySubmitted} />
      <DashboardExportReadySection items={summary.exportReadyApplicants} />
    </div>
  );
}
