import type { ReactNode } from "react";
import { DetailSection } from "@/components/office/detail-section";
import { DetailRow } from "@/components/office/detail-row";
import { displayValue, formatGenderLabel, formatGermanDateOnly, formatMaritalStatusLabel } from "@/lib/office/applicant-detail-labels";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

type ApplicantPersonalDataSectionProps = {
  detail: OfficeApplicantDetail;
  /** Staff Bearbeiten control, rendered next to the heading. */
  headerAction?: ReactNode;
};

// Same field set as lib/applicants/review-service.ts's own
// buildPersonalDataSection (the applicant's own read-only Review view).
export function ApplicantPersonalDataSection({ detail, headerAction }: ApplicantPersonalDataSectionProps) {
  return (
    <DetailSection title="Persönlich" headerAction={headerAction}>
      <DetailRow label="Anrede" value={displayValue(detail.salutation)} />
      <DetailRow label="Vorname" value={displayValue(detail.firstName)} />
      <DetailRow label="Nachname" value={displayValue(detail.lastName)} />
      <DetailRow label="Geburtsdatum" value={formatGermanDateOnly(detail.dateOfBirth)} />
      <DetailRow label="Geburtsort" value={displayValue(detail.placeOfBirth)} />
      <DetailRow label="Geburtsland" value={displayValue(detail.countryOfBirth)} />
      <DetailRow label="Staatsangehörigkeit" value={displayValue(detail.nationality)} />
      <DetailRow label="Geschlecht" value={formatGenderLabel(detail.gender)} />
      <DetailRow label="Familienstand" value={formatMaritalStatusLabel(detail.maritalStatus)} />
    </DetailSection>
  );
}
