import { DetailSection } from "@/components/office/detail-section";
import { DetailRow } from "@/components/office/detail-row";
import {
  displayBoolean,
  displayValue,
  formatGermanDateOnly,
  formatInsuranceStatusLabel,
  formatInsuranceTypeLabel,
} from "@/lib/office/applicant-detail-labels";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

type ApplicantAdditionalInfoSectionProps = {
  detail: OfficeApplicantDetail;
};

// Same conditional-permit-rows rule as
// lib/applicants/review-service.ts's own buildAdditionalInfoSection:
// residence/work-permit rows only ever apply to a confirmed non-EU
// applicant (isEuCitizen === false); an EU applicant's permit columns
// are always null, and a still-undetermined (null) applicant has no
// permit answers to show — rather than three "Nicht angegeben" rows in
// either case, they're omitted entirely. permitValidUntil is shown only
// when it actually has a value, same as Review.
export function ApplicantAdditionalInfoSection({ detail }: ApplicantAdditionalInfoSectionProps) {
  return (
    <DetailSection title="Zusätzliche Angaben">
      <DetailRow label="Versicherungsart" value={formatInsuranceTypeLabel(detail.insuranceType)} />
      <DetailRow label="Versicherungsstatus" value={formatInsuranceStatusLabel(detail.insuranceStatus)} />
      <DetailRow label="Krankenkasse" value={displayValue(detail.providerName)} />
      {detail.isEuCitizen === false && (
        <>
          <DetailRow label="Gültiger Aufenthaltstitel" value={displayBoolean(detail.hasResidencePermit)} />
          <DetailRow label="Gültige Arbeitserlaubnis" value={displayBoolean(detail.hasWorkPermit)} />
          {detail.permitValidUntil && (
            <DetailRow label="Gültig bis" value={formatGermanDateOnly(detail.permitValidUntil)} />
          )}
        </>
      )}
    </DetailSection>
  );
}
