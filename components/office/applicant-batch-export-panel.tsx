"use client";

import { useState } from "react";
import { ApplicantTable } from "@/components/office/applicant-table";
import { BatchExportButton } from "@/components/office/batch-export-button";
import { formatApplicantName } from "@/lib/office/applicant-labels";
import type { ApplicantListParams } from "@/lib/office/applicant-list-params";
import type { OfficeApplicantListItem } from "@/lib/office/applicants-list-service";

type ApplicantBatchExportPanelProps = {
  items: OfficeApplicantListItem[];
  params: ApplicantListParams;
};

/**
 * Owns the one piece of shared state batch selection needs — which
 * applicantIds on the current page are selected — and wires it to both
 * the table's checkboxes and the zvoove transfer button's count/payload. A
 * single `useState<Set<string>>` here, not a Context/provider: the
 * table and the button are direct children of exactly this one
 * component, so lifting state to their shared parent is already the
 * simplest structure that works (Part A's own "prefer the simplest
 * client-state structure" call).
 *
 * Selection is page-scoped only (Part A §8): this component is given a
 * `key` derived from the current filter/sort/page params by its caller
 * (app/office/(dashboard)/applicants/page.tsx), so React remounts it —
 * and its useState — fresh on any navigation that changes which
 * `items` it receives. That remount is what actually satisfies "should
 * behave correctly when filtering, sorting, or pagination changes"
 * (Part A §7): there is no reconciliation logic here trying to carry a
 * stale selection across a changed item set, because the component
 * carrying that state never survives the navigation in the first place.
 */
export function ApplicantBatchExportPanel({ items, params }: ApplicantBatchExportPanelProps) {
  const [selectedApplicantIds, setSelectedApplicantIds] = useState<ReadonlySet<string>>(new Set());

  const eligibleIds = items.filter((item) => item.workflowStatus === "export_ready").map((item) => item.applicantId);
  const allEligibleSelected = eligibleIds.length > 0 && eligibleIds.every((id) => selectedApplicantIds.has(id));
  // Only applicants that are still export_ready on the current page are
  // submitted. Transferred applicants are removed from the selection
  // explicitly (deselectApplicants) and leave export_ready on refresh;
  // failed ones stay selected so they can be retried.
  const selectedApplicants = items
    .filter((item) => item.workflowStatus === "export_ready" && selectedApplicantIds.has(item.applicantId))
    .map((item) => ({ applicantId: item.applicantId, displayName: formatApplicantName(item.firstName, item.lastName) }));

  function toggleApplicant(applicantId: string) {
    setSelectedApplicantIds((current) => {
      const next = new Set(current);
      if (next.has(applicantId)) {
        next.delete(applicantId);
      } else {
        next.add(applicantId);
      }
      return next;
    });
  }

  function deselectApplicants(applicantIds: string[]) {
    setSelectedApplicantIds((current) => {
      const next = new Set(current);
      for (const id of applicantIds) {
        next.delete(id);
      }
      return next;
    });
  }

  function toggleAllEligible() {
    setSelectedApplicantIds((current) => {
      if (allEligibleSelected) {
        const next = new Set(current);
        for (const id of eligibleIds) {
          next.delete(id);
        }
        return next;
      }
      return new Set([...current, ...eligibleIds]);
    });
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex justify-end">
        <BatchExportButton selectedApplicants={selectedApplicants} onTransferred={deselectApplicants} />
      </div>
      <ApplicantTable
        items={items}
        params={params}
        selectedApplicantIds={selectedApplicantIds}
        onToggleApplicant={toggleApplicant}
        onToggleAllEligible={toggleAllEligible}
      />
    </div>
  );
}
