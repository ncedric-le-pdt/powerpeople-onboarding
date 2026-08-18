import { DetailSection } from "@/components/office/detail-section";
import { DetailRow } from "@/components/office/detail-row";
import {
  displayValue,
  formatGermanDateOnly,
  formatInsuranceStatusLabel,
  formatInsuranceTypeLabel,
} from "@/lib/office/applicant-detail-labels";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

// Same conditional-permit-rows rule as
// lib/applicants/review-service.ts's own buildAdditionalInfoSection:
// residence/work-permit rows only ever apply to a confirmed non-EU
// applicant (isEuCitizen === false); an EU applicant's permit dates are
// always null, and a still-undetermined (null) applicant has nothing to
// show — rather than empty "Nicht angegeben" rows in either case, the
// whole permit block is omitted. Each date row is then shown only when
// it actually has a value (UX refinement ticket, Change 3: both permits
// are optional/non-blocking, so an EU-eligible non-EU applicant may
// genuinely have supplied neither, one, or both dates).
type ApplicantAdditionalInfoSectionProps = {
  detail: OfficeApplicantDetail;
};

export function ApplicantAdditionalInfoSection({ detail }: ApplicantAdditionalInfoSectionProps) {
  return (
    <DetailSection title="Zusätzliche Angaben">
      <DetailRow label="Versicherungsart" value={formatInsuranceTypeLabel(detail.insuranceType)} />
      <DetailRow label="Versicherungsstatus" value={formatInsuranceStatusLabel(detail.insuranceStatus)} />
      <DetailRow label="Krankenkasse" value={displayValue(detail.providerName)} />
      {detail.isEuCitizen === false && (
        <>
          {detail.residencePermitValidUntil && (
            <DetailRow
              label="Aufenthaltstitel gültig bis"
              value={formatGermanDateOnly(detail.residencePermitValidUntil)}
            />
          )}
          {detail.workPermitValidUntil && (
            <DetailRow
              label="Arbeitserlaubnis gültig bis"
              value={formatGermanDateOnly(detail.workPermitValidUntil)}
            />
          )}
        </>
      )}
    </DetailSection>
  );
}
