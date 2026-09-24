import { DetailSection } from "@/components/office/detail-section";
import { DetailRow } from "@/components/office/detail-row";
import {
  displayBoolean,
  displayValue,
  formatEmploymentTypeLabel,
  formatGermanDateOnly,
  formatSecondaryEmploymentTypeLabel,
} from "@/lib/office/applicant-detail-labels";
import { formatCurrentStatusLabel } from "@/lib/office/applicant-labels";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

type ApplicantEmploymentSectionProps = {
  detail: OfficeApplicantDetail;
};

// Aktueller Status reuses lib/office/applicant-labels.ts's own
// formatCurrentStatusLabel (Ticket 5.13.2B) rather than a second,
// competing label map for the same enum. preferred_employment_type is
// included even though update_employment stopped accepting it as of
// Ticket 5.11.3 — see the office_get_applicant_detail migration's own
// comment: it's legacy-frozen, not obsolete, and the applicant's own
// Review page still shows it. weekly_hours/employment_priority are
// deliberately NOT rendered here (launch-critical Office UI ticket) —
// display-only removal: detail.weeklyHours/detail.employmentPriority
// are still loaded and typed on OfficeApplicantDetail, unchanged in the
// database and in the applicant's own Review page. has_secondary_employment/
// secondary_employment_type/secondary_employment_other/
// apprenticeship_company_name (Ticket 5.11.2) are shown here even
// though Review itself doesn't yet display them — this ticket's own
// scope explicitly asks for them.
export function ApplicantEmploymentSection({ detail }: ApplicantEmploymentSectionProps) {
  return (
    <DetailSection title="Beschäftigung">
      <DetailRow label="Aktueller Status" value={formatCurrentStatusLabel(detail.currentStatus)} />
      {detail.currentStatus === "other" && (
        <DetailRow label="Sonstiger Status" value={displayValue(detail.otherCurrentStatus)} />
      )}
      <DetailRow label="Art der Beschäftigung" value={formatEmploymentTypeLabel(detail.preferredEmploymentType)} />
      <DetailRow label="Gewünschter Eintrittstermin" value={formatGermanDateOnly(detail.desiredStartDate)} />
      <DetailRow label="Nebenbeschäftigung" value={displayBoolean(detail.hasSecondaryEmployment)} />
      {detail.hasSecondaryEmployment === true && (
        <DetailRow
          label="Art der Nebenbeschäftigung"
          value={formatSecondaryEmploymentTypeLabel(detail.secondaryEmploymentType)}
        />
      )}
      {detail.hasSecondaryEmployment === true && detail.secondaryEmploymentType === "other" && (
        <DetailRow label="Sonstige Nebenbeschäftigung" value={displayValue(detail.secondaryEmploymentOther)} />
      )}
      {detail.currentStatus === "apprentice" && (
        <DetailRow label="Ausbildungsbetrieb" value={displayValue(detail.apprenticeshipCompanyName)} />
      )}
    </DetailSection>
  );
}
