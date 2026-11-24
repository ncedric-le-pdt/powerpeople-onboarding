"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { HighlightedName } from "@/components/office/find-in-table";
import Link from "next/link";
import { ApplicantStatusBadge } from "@/components/office/applicant-status-badge";
import { WorkflowStatusBadge } from "@/components/office/workflow-status-badge";
import { SortButton } from "@/components/office/sort-button";
import { OperationalOutcomeControls } from "@/components/office/operational-outcome-controls";
import { NotAttendedButton } from "@/components/office/not-attended-button";
import {
  formatApplicantName,
  formatCurrentStatusLabel,
  formatGermanDate,
  formatGermanDateTime,
} from "@/lib/office/applicant-labels";
import type { ApplicantListParams } from "@/lib/office/applicant-list-params";
import { buildApplicantDetailHref } from "@/lib/office/applicant-navigation";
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

/** True when the click originated inside an element that handles its own interaction (checkbox, link, button) — those must never also trigger row navigation. */
function isInteractiveElement(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.closest("a, button, input, label, select, textarea") !== null;
}

/**
 * Table rows navigate to /office/applicants/[applicantId] via a plain
 * row-level onClick (router.push), not the old "stretched-link"
 * `::after`/`position: relative` overlay pattern — that pattern's
 * clickable area depends on the `<tr>` reliably being the containing
 * block for an absolutely positioned descendant, which browsers don't
 * resolve consistently for table-row boxes; when it fails, the overlay
 * can bleed across row boundaries and hijack clicks meant for a
 * different row. handleRowClick ignores clicks that originate inside
 * an interactive element (checkbox, the "Öffnen" link itself) so those
 * keep their own behavior — checkboxes never navigate, and "Öffnen"
 * stays a real, Tab-reachable `<a>` for keyboard/screen-reader users.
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
  const router = useRouter();
  const eligibleItems = items.filter(isEligibleForBatchExport);
  const selectedEligibleCount = eligibleItems.filter((item) => selectedApplicantIds.has(item.applicantId)).length;

  // Detail links carry this list's filters/sort/page and the row's
  // position, so the detail page's Previous/Next walks this same list.
  function detailHref(applicantId: string, index: number) {
    return buildApplicantDetailHref(applicantId, { source: "list", list: params, position: index });
  }

  function handleRowClick(href: string) {
    return (event: React.MouseEvent<HTMLTableRowElement>) => {
      if (isInteractiveElement(event.target)) return;
      router.push(href);
    };
  }

  return (
    <div className="relative overflow-x-auto rounded-2xl border border-brand-border bg-white">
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
          {items.map((item, index) => {
            const applicantName = formatApplicantName(item.firstName, item.lastName);
            const href = detailHref(item.applicantId, index);
            const eligible = isEligibleForBatchExport(item);
            return (
              <tr
                key={item.applicantId}
                data-record-id={item.applicantId}
                onClick={handleRowClick(href)}
                className="cursor-pointer hover:bg-brand-bg-secondary/60"
              >
                <td className="px-4 py-3">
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
                <td className="px-4 py-3 font-medium text-brand-charcoal">
                  <HighlightedName text={applicantName} />
                </td>
                <td className="px-4 py-3 text-brand-muted">{item.email}</td>
                <td className="px-4 py-3">
                  <ApplicantStatusBadge status={item.status} notAttended={item.notAttended} />
                  {item.operationalOutcome && item.operationalOutcome !== "active" && (
                    <span className="ml-2 inline-flex items-center rounded-full bg-brand-bg-secondary px-2.5 py-0.5 text-xs font-medium text-brand-muted">
                      {item.operationalOutcome === "nicht_angetreten" ? "Nicht angetreten" : "Manuell erledigt"}
                    </span>
                  )}
                  {item.canMarkNotAttended && (
                    <div className="mt-1">
                      <NotAttendedButton applicantId={item.applicantId} applicantName={applicantName} />
                    </div>
                  )}
                </td>
                <td className="px-4 py-3 text-brand-muted">{formatCurrentStatusLabel(item.currentStatus)}</td>
                <td className="px-4 py-3">
                  <WorkflowStatusBadge status={item.workflowStatus} />
                </td>
                <td className="px-4 py-3 text-brand-muted">{formatGermanDateTime(item.lastActivityAt)}</td>
                <td className="px-4 py-3 text-brand-muted">{formatGermanDate(item.createdAt)}</td>
                <td className="px-4 py-3 text-right">
                  <OperationalOutcomeControls
                    applicantId={item.applicantId}
                    applicantName={applicantName}
                    canMarkNichtAngetreten={item.canMarkNichtAngetreten === true}
                    canMarkManuellErledigt={item.canMarkManuellErledigt === true}
                  />
                  <Link
                    href={href}
                    aria-label={`${applicantName} öffnen`}
                    className="font-medium text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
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
