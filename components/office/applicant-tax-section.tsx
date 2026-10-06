import { DetailSection } from "@/components/office/detail-section";
import { DetailRow } from "@/components/office/detail-row";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

type ApplicantTaxSectionProps = {
  detail: OfficeApplicantDetail;
};

// taxIdMasked arrives already masked from
// lib/office/applicant-detail-service.ts — this component never sees,
// and could not accidentally render, the raw value.
export function ApplicantTaxSection({ detail }: ApplicantTaxSectionProps) {
  return (
    <DetailSection title="Steuer">
      <DetailRow label="Steuer-ID" value={detail.taxIdMasked} />
    </DetailSection>
  );
}
