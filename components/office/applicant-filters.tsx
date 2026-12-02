"use client";

import { type ChangeEvent } from "react";
import { useRouter } from "next/navigation";
import { Select } from "@/components/ui/select";
import { ApplicantSearchAutocomplete } from "@/components/office/applicant-search-autocomplete";
import { APPLICANT_STATUS_LABELS, CURRENT_STATUS_LABELS, OFFICE_WORKFLOW_STATUS_LABELS } from "@/lib/office/applicant-labels";
import { buildApplicantListHref, isOutcomeView, OUTCOME_FILTER_VALUES, type ApplicantListParams } from "@/lib/office/applicant-list-params";
import type { OfficeApplicantCurrentStatus, OfficeApplicantStatus } from "@/lib/office/applicants-list-service";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";

const ALL_VALUE = "";

const STATUS_OPTIONS = [
  { value: ALL_VALUE, label: "Alle" },
  ...(Object.entries(APPLICANT_STATUS_LABELS) as [OfficeApplicantStatus, string][]).map(([value, label]) => ({
    value,
    label,
  })),
  // Operational outcomes: concluded applicants, reachable directly (no need to find the Verlauf link).
  { value: OUTCOME_FILTER_VALUES[0], label: "Nicht angetreten" },
  { value: OUTCOME_FILTER_VALUES[1], label: "Manuell erledigt" },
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

  function handleStatusChange(event: ChangeEvent<HTMLSelectElement>) {
    const value = event.target.value as OfficeApplicantStatus | (typeof OUTCOME_FILTER_VALUES)[number] | "";
    if (value === "nicht_angetreten" || value === "manuell_erledigt") {
      router.push(buildApplicantListHref(current, { status: null, view: value, page: 1 }));
      return;
    }
    // An onboarding status (or "Alle") replaces an outcome filter; the Verlauf view stays as it is.
    router.push(
      buildApplicantListHref(current, {
        status: value ? value : null,
        view: isOutcomeView(current.view) ? undefined : current.view,
        page: 1,
      }),
    );
  }

  function handleCurrentStatusChange(event: ChangeEvent<HTMLSelectElement>) {
    const value = event.target.value as OfficeApplicantCurrentStatus | "";
    router.push(buildApplicantListHref(current, { currentStatus: value ? value : null, page: 1 }));
  }

  function handleWorkflowStatusChange(event: ChangeEvent<HTMLSelectElement>) {
    const value = event.target.value as OfficeWorkflowStatus | "";
    router.push(buildApplicantListHref(current, { workflowStatus: value ? [value] : null, page: 1 }));
  }

  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:flex-wrap sm:items-end">
      <ApplicantSearchAutocomplete key={current.search ?? ""} current={current} />

      <div className="sm:w-56">
        <Select
          label="Bewerberstatus"
          value={isOutcomeView(current.view) ? current.view : (current.status ?? ALL_VALUE)}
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
          value={current.workflowStatus?.length === 1 ? current.workflowStatus[0] : ALL_VALUE}
          onChange={handleWorkflowStatusChange}
          options={WORKFLOW_STATUS_OPTIONS}
        />
      </div>
    </div>
  );
}
