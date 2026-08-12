import Link from "next/link";
import { OFFICE_WORKFLOW_STATUS_LABELS } from "@/lib/office/applicant-labels";
import { buildApplicantListHref, DEFAULT_SORT_BY, DEFAULT_SORT_DIR } from "@/lib/office/applicant-list-params";
import type { OfficeDashboardCounts } from "@/lib/office/dashboard-service";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";

type DashboardKpiCardsProps = {
  counts: OfficeDashboardCounts;
};

const CARD_ORDER: { status: OfficeWorkflowStatus; count: keyof OfficeDashboardCounts }[] = [
  { status: "submitted", count: "submitted" },
  { status: "in_review", count: "inReview" },
  { status: "clarification_required", count: "clarificationRequired" },
  { status: "applicant_corrected", count: "applicantCorrected" },
  { status: "approved", count: "approved" },
  { status: "export_ready", count: "exportReady" },
];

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
 * The six workflow-state KPI cards (Ticket 5.13.5 §3) — count, German
 * label (reused from applicant-labels.ts, never a raw enum value), and
 * a link to /office/applicants pre-filtered to that exact workflow
 * state (via the Prüfstatus select Ticket 5.13.5 also added there — the
 * link both filters *and* lands on a page where Office can see and
 * change that same filter, not a dead-end URL param).
 */
export function DashboardKpiCards({ counts }: DashboardKpiCardsProps) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 lg:grid-cols-6">
      {CARD_ORDER.map(({ status, count }) => (
        <Link
          key={status}
          href={buildApplicantListHref(BASE_LIST_PARAMS, { workflowStatus: status })}
          className="flex flex-col gap-1 rounded-2xl border border-brand-border bg-white p-4 shadow-sm outline-none transition hover:border-brand-pink/40 hover:shadow-md focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2 sm:p-5"
        >
          <span className="text-2xl font-bold text-brand-charcoal">{counts[count]}</span>
          <span className="text-sm text-brand-muted">{OFFICE_WORKFLOW_STATUS_LABELS[status]}</span>
        </Link>
      ))}
    </div>
  );
}
