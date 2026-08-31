import Link from "next/link";
import { OFFICE_WORKFLOW_STATUS_LABELS } from "@/lib/office/applicant-labels";
import { buildApplicantListHref, DEFAULT_SORT_BY, DEFAULT_SORT_DIR } from "@/lib/office/applicant-list-params";
import type { OfficeDashboardCounts } from "@/lib/office/dashboard-service";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";

type DashboardKpiCardsProps = {
  counts: OfficeDashboardCounts;
};

// A neutral base — the dashboard has no "current list params" of its
// own to build from, so buildApplicantListHref's overrides are applied
// on top of an all-defaults state, same shape parseApplicantListParams
// itself would derive from an empty URL.
const BASE_LIST_PARAMS = {
  search: null,
  status: null,
  currentStatus: null,
  workflowStatus: null,
  page: 1,
  sortBy: DEFAULT_SORT_BY,
  sortDir: DEFAULT_SORT_DIR,
};

/**
 * The three dashboard KPI cards — Neu / Aktualisierung / Exportbereit.
 * "Aktualisierung" is a *display-only* grouping of two distinct
 * workflow statuses (missing_info_requested + supplied): its count is
 * the sum of both counts already returned by office_get_dashboard_summary
 * (nothing is merged at the database level — see that RPC's own header
 * comment), and its link filters the applicant list to *both* statuses
 * at once (office_list_applicants' p_workflow_status is an array for
 * exactly this reason). The applicant list itself still tells the two
 * statuses apart — different label ("In Nachreichung" / "Nachgereicht"),
 * different color (WorkflowStatusBadge) — this card is a dashboard-level
 * grouping only, "Aktualisierung" is never a real workflow status.
 */
export function DashboardKpiCards({ counts }: DashboardKpiCardsProps) {
  const cards: { key: string; label: string; count: number; workflowStatus: OfficeWorkflowStatus[] }[] = [
    { key: "new", label: OFFICE_WORKFLOW_STATUS_LABELS.new, count: counts.new, workflowStatus: ["new"] },
    {
      key: "aktualisierung",
      label: "Aktualisierung",
      count: counts.missingInfoRequested + counts.supplied,
      workflowStatus: ["missing_info_requested", "supplied"],
    },
    {
      key: "export_ready",
      label: OFFICE_WORKFLOW_STATUS_LABELS.export_ready,
      count: counts.exportReady,
      workflowStatus: ["export_ready"],
    },
  ];

  return (
    <div className="grid grid-cols-1 gap-3 sm:gap-4 sm:grid-cols-3">
      {cards.map((card) => (
        <Link
          key={card.key}
          href={buildApplicantListHref(BASE_LIST_PARAMS, { workflowStatus: card.workflowStatus })}
          className="flex flex-col gap-1 rounded-2xl border border-brand-border bg-white p-4 shadow-sm outline-none transition hover:border-brand-pink/40 hover:shadow-md focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2 sm:p-5"
        >
          <span className="text-2xl font-bold text-brand-charcoal">{card.count}</span>
          <span className="text-sm text-brand-muted">{card.label}</span>
        </Link>
      ))}
    </div>
  );
}
