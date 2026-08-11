import { DetailSection } from "@/components/office/detail-section";
import { DetailRow } from "@/components/office/detail-row";
import { displayValue } from "@/lib/office/applicant-detail-labels";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

type ApplicantBankTaxSectionProps = {
  detail: OfficeApplicantDetail;
};

// ibanMasked/taxIdMasked arrive already masked from
// lib/office/applicant-detail-service.ts — this component never sees,
// and could not accidentally render, the raw values.
export function ApplicantBankTaxSection({ detail }: ApplicantBankTaxSectionProps) {
  return (
    <DetailSection title="Bank & Steuer">
      <DetailRow label="Kontoinhaber" value={displayValue(detail.accountHolder)} />
      <DetailRow label="IBAN" value={detail.ibanMasked} />
      <DetailRow label="Steuer-ID" value={detail.taxIdMasked} />
    </DetailSection>
  );
}
