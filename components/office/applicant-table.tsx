"use client";

import { useEffect, useRef } from "react";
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
  selectedApplicantIds: ReadonlySet<string>;
  onToggleApplicant: (applicantId: string) => void;
  onToggleAllEligible: () => void;
};

function ariaSortFor(params: ApplicantListParams, column: OfficeApplicantSortBy): "ascending" | "descending" | undefined {
  if (params.sortBy !== column) return undefined;
  return params.sortDir === "asc" ? "ascending" : "descending";
}

function isEligibleForBatchExport(item: OfficeApplicantListItem): boolean {
  return item.workflowStatus === "export_ready";
}

type SelectAllEligibleCheckboxProps = {
  eligibleCount: number;
  selectedEligibleCount: number;
  onToggleAllEligible: () => void;
};

/**
 * Tri-state "select all eligible on this page" header checkbox
 * (Part A §4) — indeterminate isn't a JSX attribute, so it's set
 * imperatively via a ref, same pattern as ConfirmDialog's own
 * ref-driven native <dialog> control elsewhere in this codebase.
 * Disabled with no eligible applicants on the current page at all
 * (nothing to select), same "disabled, not hidden, with an accessible
 * reason" posture as a single ineligible row's own checkbox.
 */
function SelectAllEligibleCheckbox({
  eligibleCount,
  selectedEligibleCount,
  onToggleAllEligible,
}: SelectAllEligibleCheckboxProps) {
  const ref = useRef<HTMLInputElement>(null);
  const allSelected = eligibleCount > 0 && selectedEligibleCount === eligibleCount;
  const someSelected = selectedEligibleCount > 0 && !allSelected;

  useEffect(() => {
    if (ref.current) {
      ref.current.indeterminate = someSelected;
    }
  }, [someSelected]);

  return (
    <input
      ref={ref}
      type="checkbox"
      checked={allSelected}
      disabled={eligibleCount === 0}
      onChange={onToggleAllEligible}
      aria-label="Alle exportbereiten Bewerber:innen auf dieser Seite auswählen"
      className="h-4 w-4 rounded border-brand-border accent-brand-pink disabled:cursor-not-allowed disabled:opacity-40"
    />
  );
}

/**
 * Table rows navigate to /office/applicants/[applicantId] via the
 * "stretched-link" pattern (UX refinement ticket, Change 7): the
 * "Öffnen" text stays a single real `<a>` element, and an `::after`
 * pseudo-element (`after:inset-0`) stretches its clickable area to
 * cover the entire `<tr>` (which needs `position: relative` as the
 * containing block for that). Batch selection (Part A) adds a second
 * interactive control per row — the per-applicant checkbox — which
 * now DOES need `position: relative` + a higher stacking context
 * (`relative z-10` on its own <td>) to stay clickable above that same
 * stretched-link overlay; the row's own onChange never calls
 * preventDefault/stopPropagation because none is needed — the
 * checkbox, not the pseudo-element, is the actual click target once
 * it paints on top, so no navigation is ever triggered by clicking it.
 * Keyboard/screen-reader users still get one genuine, Tab-reachable
 * link per row for navigation, entirely independent of the checkbox's
 * own Tab stop.
 *
 * Selection state itself is owned by the caller (a client component
 * one level up, e.g. ApplicantBatchExportPanel) — this component is
 * purely controlled, so it never has to reconcile its own selection
 * state against changing `items` when filters/sort/pagination change;
 * the owner's own remount-on-navigation strategy (see that component's
 * own comment) is what actually guarantees stale selection never
 * survives a navigation, this component just renders whatever it's
 * given.
 */
export function ApplicantTable({
  items,
  params,
  selectedApplicantIds,
  onToggleApplicant,
  onToggleAllEligible,
}: ApplicantTableProps) {
  const eligibleItems = items.filter(isEligibleForBatchExport);
  const selectedEligibleCount = eligibleItems.filter((item) => selectedApplicantIds.has(item.applicantId)).length;

  return (
    <div className="overflow-x-auto rounded-2xl border border-brand-border bg-white">
      <table className="w-full min-w-[1000px] text-left text-sm">
        <thead className="border-b border-brand-border bg-brand-bg-secondary text-xs uppercase tracking-wide text-brand-muted">
          <tr>
            <th scope="col" className="px-4 py-3">
              <SelectAllEligibleCheckbox
                eligibleCount={eligibleItems.length}
                selectedEligibleCount={selectedEligibleCount}
                onToggleAllEligible={onToggleAllEligible}
              />
            </th>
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
            const eligible = isEligibleForBatchExport(item);
            return (
              <tr key={item.applicantId} className="relative hover:bg-brand-bg-secondary/60">
                <td className="relative z-10 px-4 py-3">
                  {eligible ? (
                    <input
                      type="checkbox"
                      checked={selectedApplicantIds.has(item.applicantId)}
                      onChange={() => onToggleApplicant(item.applicantId)}
                      aria-label={`${applicantName} für den Batch-Export auswählen`}
                      className="h-4 w-4 rounded border-brand-border accent-brand-pink"
                    />
                  ) : (
                    <input
                      type="checkbox"
                      disabled
                      aria-label={`${applicantName} nicht auswählbar – nur exportbereite Bewerber:innen können exportiert werden`}
                      title="Nur exportbereite Bewerber:innen können ausgewählt werden."
                      className="h-4 w-4 rounded border-brand-border opacity-40 disabled:cursor-not-allowed"
                    />
                  )}
                </td>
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
