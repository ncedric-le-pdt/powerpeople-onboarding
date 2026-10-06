import { DetailSection } from "@/components/office/detail-section";
import { DetailRow } from "@/components/office/detail-row";
import { displayValue } from "@/lib/office/applicant-detail-labels";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

type ApplicantBankSectionProps = {
  detail: OfficeApplicantDetail;
};

// ibanMasked arrives already masked from
// lib/office/applicant-detail-service.ts — this component never sees,
// and could not accidentally render, the raw value.
export function ApplicantBankSection({ detail }: ApplicantBankSectionProps) {
  return (
    <DetailSection title="Bank">
      <DetailRow label="Kontoinhaber" value={displayValue(detail.accountHolder)} />
      <DetailRow label="IBAN" value={detail.ibanMasked} />
    </DetailSection>
  );
}
