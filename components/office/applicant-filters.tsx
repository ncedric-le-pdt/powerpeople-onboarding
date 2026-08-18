"use client";

import { type ChangeEvent, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Search } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { APPLICANT_STATUS_LABELS, CURRENT_STATUS_LABELS, OFFICE_WORKFLOW_STATUS_LABELS } from "@/lib/office/applicant-labels";
import { buildApplicantListHref, type ApplicantListParams } from "@/lib/office/applicant-list-params";
import type { OfficeApplicantCurrentStatus, OfficeApplicantStatus } from "@/lib/office/applicants-list-service";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";

const ALL_VALUE = "";

const STATUS_OPTIONS = [
  { value: ALL_VALUE, label: "Alle" },
  ...(Object.entries(APPLICANT_STATUS_LABELS) as [OfficeApplicantStatus, string][]).map(([value, label]) => ({
    value,
    label,
  })),
];

const CURRENT_STATUS_OPTIONS = [
  { value: ALL_VALUE, label: "Alle" },
  ...(Object.entries(CURRENT_STATUS_LABELS) as [OfficeApplicantCurrentStatus, string][]).map(
    ([value, label]) => ({ value, label }),
  ),
];

const WORKFLOW_STATUS_OPTIONS = [
  { value: ALL_VALUE, label: "Alle" },
  ...(Object.entries(OFFICE_WORKFLOW_STATUS_LABELS) as [OfficeWorkflowStatus, string][]).map(
    ([value, label]) => ({ value, label }),
  ),
];

type ApplicantFiltersProps = {
  current: ApplicantListParams;
};

/**
 * The only interactive filter surface on /office/applicants. Search is
 * free text, so it commits on submit (Enter or the search button) —
 * never on every keystroke, which would spam navigations. The three
 * selects apply immediately on change, since a closed, fixed-choice
 * list has no "still typing" state to wait out. Every change resets
 * page to 1 (via buildApplicantListHref's overrides), and every
 * navigation carries the *other* current filters forward untouched —
 * changing status never clears an active search, and vice versa. The
 * Prüfstatus select is what makes a dashboard KPI card's deep link
 * (e.g. "In Nachreichung" → ?workflowStatus=missing_info_requested)
 * land on a page that shows *and lets Office change* that same filter,
 * not just a URL param with no visible control for it.
 */
export function ApplicantFilters({ current }: ApplicantFiltersProps) {
  const router = useRouter();

  function handleSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    const rawSearch = String(formData.get("search") ?? "").trim();
    router.push(buildApplicantListHref(current, { search: rawSearch ? rawSearch : null, page: 1 }));
  }

  function handleStatusChange(event: ChangeEvent<HTMLSelectElement>) {
    const value = event.target.value as OfficeApplicantStatus | "";
    router.push(buildApplicantListHref(current, { status: value ? value : null, page: 1 }));
  }

  function handleCurrentStatusChange(event: ChangeEvent<HTMLSelectElement>) {
    const value = event.target.value as OfficeApplicantCurrentStatus | "";
    router.push(buildApplicantListHref(current, { currentStatus: value ? value : null, page: 1 }));
  }

  function handleWorkflowStatusChange(event: ChangeEvent<HTMLSelectElement>) {
    const value = event.target.value as OfficeWorkflowStatus | "";
    router.push(buildApplicantListHref(current, { workflowStatus: value ? value : null, page: 1 }));
  }

  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:flex-wrap sm:items-end">
      <form onSubmit={handleSearchSubmit} className="flex flex-1 items-end gap-2 sm:min-w-[240px]">
        <Input
          key={current.search ?? ""}
          name="search"
          label="Suche"
          placeholder="Name oder E-Mail"
          defaultValue={current.search ?? ""}
          className="w-full"
        />
        <Button type="submit" variant="secondary" aria-label="Suchen">
          <Search className="size-4" aria-hidden="true" />
        </Button>
      </form>

      <div className="sm:w-56">
        <Select
          label="Bewerberstatus"
          value={current.status ?? ALL_VALUE}
          onChange={handleStatusChange}
          options={STATUS_OPTIONS}
        />
      </div>

      <div className="sm:w-56">
        <Select
          label="Beschäftigungsstatus"
          value={current.currentStatus ?? ALL_VALUE}
          onChange={handleCurrentStatusChange}
          options={CURRENT_STATUS_OPTIONS}
        />
      </div>

      <div className="sm:w-56">
        <Select
          label="Prüfstatus"
          value={current.workflowStatus ?? ALL_VALUE}
          onChange={handleWorkflowStatusChange}
          options={WORKFLOW_STATUS_OPTIONS}
        />
      </div>
    </div>
  );
}
