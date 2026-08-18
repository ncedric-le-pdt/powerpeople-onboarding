import Link from "next/link";
import { ApplicantStatusBadge } from "@/components/office/applicant-status-badge";
import { WorkflowStatusBadge } from "@/components/office/workflow-status-badge";
import { SortButton } from "@/components/office/sort-button";
import {
  formatApplicantName,
  formatCurrentStatusLabel,
  formatGermanDate,
  formatGermanDateTime,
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
 * inside each sortable header. Each row navigates to
 * /office/applicants/[applicantId] via the "stretched-link" pattern
 * (UX refinement ticket, Change 7): the "Öffnen" text stays a single
 * real `<a>` element, and an `::after` pseudo-element (`after:inset-0`)
 * stretches its clickable area to cover the entire `<tr>` (which needs
 * `position: relative` as the containing block for that). This is
 * click-anywhere-on-the-row behavior built from exactly one real link —
 * there is no separate row-level onClick handler, so there is no
 * "nested interactive elements" conflict to create a double-navigation
 * bug in the first place. Keyboard/screen-reader users still get one
 * genuine, Tab-reachable link per row (native `<a>` semantics, no
 * synthetic click handling), and its accessible name includes the
 * applicant's name (not just "Öffnen") so multiple rows' links remain
 * distinguishable when browsing by link name rather than by row.
 * Nothing else in a row is interactive, so no other control needs
 * `position: relative` / a higher z-index to stay clickable above the
 * stretched link.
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
          {items.map((item) => {
            const applicantName = formatApplicantName(item.firstName, item.lastName);
            return (
              <tr key={item.applicantId} className="relative hover:bg-brand-bg-secondary/60">
                <td className="px-4 py-3 font-medium text-brand-charcoal">{applicantName}</td>
                <td className="px-4 py-3 text-brand-muted">{item.email}</td>
                <td className="px-4 py-3">
                  <ApplicantStatusBadge status={item.status} />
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
                    aria-label={`${applicantName} öffnen`}
                    className="font-medium text-brand-pink outline-none after:absolute after:inset-0 hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
                  >
                    Öffnen
                  </Link>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
