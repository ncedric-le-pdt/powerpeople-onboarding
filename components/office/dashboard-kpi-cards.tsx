import Link from "next/link";
import { OFFICE_WORKFLOW_STATUS_LABELS } from "@/lib/office/applicant-labels";
import { buildApplicantListHref, DEFAULT_SORT_BY, DEFAULT_SORT_DIR } from "@/lib/office/applicant-list-params";
import type { OfficeDashboardCounts } from "@/lib/office/dashboard-service";

type DashboardKpiCardsProps = {
  counts: OfficeDashboardCounts;
  /** Number of applicants in the document-update queue (the "Aktualisierung" section below). */
  aktualisierungCount: number;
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
 * Neu and Exportbereit count and link by workflow status. "Aktualisierung"
 * is not a workflow status: its count is the number of applicants in the
 * document-update queue (derived from documents/reminders, see
 * office_get_document_update_queue) and the card opens the dedicated
 * queue page /office/updates.
 */
export function DashboardKpiCards({ counts, aktualisierungCount }: DashboardKpiCardsProps) {
  const cards: { key: string; label: string; count: number; href: string }[] = [
    {
      key: "new",
      label: OFFICE_WORKFLOW_STATUS_LABELS.new,
      count: counts.new,
      href: buildApplicantListHref(BASE_LIST_PARAMS, { workflowStatus: ["new"] }),
    },
    { key: "aktualisierung", label: "Nachreichung offen", count: aktualisierungCount, href: "/office/updates" },
    {
      key: "export_ready",
      label: OFFICE_WORKFLOW_STATUS_LABELS.export_ready,
      count: counts.exportReady,
      href: buildApplicantListHref(BASE_LIST_PARAMS, { workflowStatus: ["export_ready"] }),
    },
  ];

  return (
    <div className="grid grid-cols-1 gap-3 sm:gap-4 sm:grid-cols-3">
      {cards.map((card) => (
        <Link
          key={card.key}
          href={card.href}
          className="flex flex-col gap-1 rounded-2xl border border-brand-border bg-white p-4 shadow-sm outline-none transition hover:border-brand-pink/40 hover:shadow-md focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2 sm:p-5"
        >
          <span className="text-2xl font-bold text-brand-charcoal">{card.count}</span>
          <span className="text-sm text-brand-muted">{card.label}</span>
        </Link>
      ))}
    </div>
  );
}
