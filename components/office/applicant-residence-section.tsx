import { DetailSection } from "@/components/office/detail-section";
import { DetailRow } from "@/components/office/detail-row";
import { formatGermanDateOnly } from "@/lib/office/applicant-detail-labels";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

type ApplicantResidenceSectionProps = {
  detail: OfficeApplicantDetail;
};

// The derived EU status itself is deliberately not displayed — it follows
// from the nationality shown under Persönlich.
//
// The section only ever applies to a confirmed non-EU applicant
// (isEuCitizen === false, same rule as lib/applicants/review-service.ts's
// buildAdditionalInfoSection); it is omitted for an EU applicant and for a
// still-undetermined (NULL) one. For a non-EU applicant it is always shown:
// both permit dates are optional/non-blocking, so a missing one reads
// "Nicht angegeben". Display only: no validity or expiry evaluation.
export function ApplicantResidenceSection({ detail }: ApplicantResidenceSectionProps) {
  if (detail.isEuCitizen !== false) {
    return null;
  }

  return (
    <DetailSection title="Aufenthalt">
      <DetailRow
        label="Aufenthaltstitel gültig bis"
        value={formatGermanDateOnly(detail.residencePermitValidUntil)}
      />
      <DetailRow
        label="Arbeitserlaubnis gültig bis"
        value={formatGermanDateOnly(detail.workPermitValidUntil)}
      />
    </DetailSection>
  );
}
