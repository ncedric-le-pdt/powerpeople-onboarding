import Link from "next/link";
import { ApplicantStatusBadge } from "@/components/office/applicant-status-badge";
import { WorkflowStatusBadge } from "@/components/office/workflow-status-badge";
import { SortButton } from "@/components/office/sort-button";
import {
  formatApplicantName,
  formatCurrentStatusLabel,
  formatGermanDate,
  formatGermanDateTime,
  formatProgress,
} from "@/lib/office/applicant-labels";
import type { ApplicantListParams } from "@/lib/office/applicant-list-params";
import type { OfficeApplicantListItem, OfficeApplicantSortBy } from "@/lib/office/applicants-list-service";

type ApplicantTableProps = {
  items: OfficeApplicantListItem[];
  params: ApplicantListParams;
};

function ariaSortFor(params: ApplicantListParams, column: OfficeApplicantSortBy): "ascending" | "descending" | undefined {
  if (params.sortBy !== column) return undefined;
  return params.sortDir === "asc" ? "ascending" : "descending";
}

/**
 * Server-rendered table — the only client-side piece is SortButton
 * inside each sortable header. The "Öffnen" action links to
 * /office/applicants/[applicantId] (Ticket 5.13.2C's read-only detail
 * page).
 */
export function ApplicantTable({ items, params }: ApplicantTableProps) {
  return (
    <div className="overflow-x-auto rounded-2xl border border-brand-border bg-white">
      <table className="w-full min-w-[1000px] text-left text-sm">
        <thead className="border-b border-brand-border bg-brand-bg-secondary text-xs uppercase tracking-wide text-brand-muted">
          <tr>
            <th scope="col" className="px-4 py-3" aria-sort={ariaSortFor(params, "name")}>
              <SortButton current={params} column="name" label="Bewerber:in" />
            </th>
            <th scope="col" className="px-4 py-3">
              E-Mail
            </th>
            <th scope="col" className="px-4 py-3" aria-sort={ariaSortFor(params, "status")}>
              <SortButton current={params} column="status" label="Status" />
            </th>
            <th scope="col" className="px-4 py-3">
              Fortschritt
            </th>
            <th scope="col" className="px-4 py-3">
              Beschäftigungsstatus
            </th>
            <th scope="col" className="px-4 py-3">
              Prüfstatus
            </th>
            <th scope="col" className="px-4 py-3" aria-sort={ariaSortFor(params, "last_activity")}>
              <SortButton current={params} column="last_activity" label="Letzte Aktivität" />
            </th>
            <th scope="col" className="px-4 py-3" aria-sort={ariaSortFor(params, "created")}>
              <SortButton current={params} column="created" label="Erstellt" />
            </th>
            <th scope="col" className="px-4 py-3">
              <span className="sr-only">Aktion</span>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-brand-border">
          {items.map((item) => (
            <tr key={item.applicantId} className="hover:bg-brand-bg-secondary/60">
              <td className="px-4 py-3 font-medium text-brand-charcoal">
                {formatApplicantName(item.firstName, item.lastName)}
              </td>
              <td className="px-4 py-3 text-brand-muted">{item.email}</td>
              <td className="px-4 py-3">
                <ApplicantStatusBadge status={item.status} />
              </td>
              <td className="px-4 py-3 text-brand-muted">
                {formatProgress(item.progressPercentage, item.currentStep)}
              </td>
              <td className="px-4 py-3 text-brand-muted">{formatCurrentStatusLabel(item.currentStatus)}</td>
              <td className="px-4 py-3">
                <WorkflowStatusBadge status={item.workflowStatus} />
              </td>
              <td className="px-4 py-3 text-brand-muted">{formatGermanDateTime(item.lastActivityAt)}</td>
              <td className="px-4 py-3 text-brand-muted">{formatGermanDate(item.createdAt)}</td>
              <td className="px-4 py-3 text-right">
                <Link
                  href={`/office/applicants/${item.applicantId}`}
                  className="font-medium text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
                >
                  Öffnen
                </Link>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
