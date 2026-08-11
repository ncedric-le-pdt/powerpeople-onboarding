import { DetailSection } from "@/components/office/detail-section";
import { DetailRow } from "@/components/office/detail-row";
import { displayValue } from "@/lib/office/applicant-detail-labels";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

type ApplicantAddressSectionProps = {
  detail: OfficeApplicantDetail;
};

// email and contactPhone are grouped here, not under Persönliche Daten —
// same grouping as lib/applicants/review-service.ts's own
// buildAddressSection (the applicant's own Review page already treats
// them as Address fields), and the migration comment for
// office_get_applicant_detail explains why this ticket follows that
// precedent over its own "expected groups" placeholder list.
export function ApplicantAddressSection({ detail }: ApplicantAddressSectionProps) {
  return (
    <DetailSection title="Adresse">
      <DetailRow label="E-Mail" value={displayValue(detail.email)} />
      <DetailRow label="Straße" value={displayValue(detail.street)} />
      <DetailRow label="Hausnummer" value={displayValue(detail.houseNumber)} />
      <DetailRow label="Adresszusatz" value={displayValue(detail.addressAddition)} />
      <DetailRow label="Postleitzahl" value={displayValue(detail.postalCode)} />
      <DetailRow label="Stadt" value={displayValue(detail.city)} />
      <DetailRow label="Land" value={displayValue(detail.country)} />
      <DetailRow label="Telefonnummer" value={displayValue(detail.contactPhone)} />
    </DetailSection>
  );
}
