import type { ReactNode } from "react";
import { DetailSection } from "@/components/office/detail-section";
import { DetailRow } from "@/components/office/detail-row";
import { displayBoolean, displayValue } from "@/lib/office/applicant-detail-labels";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

type ApplicantTaxSectionProps = {
  detail: OfficeApplicantDetail;
  /** Staff Bearbeiten control, rendered next to the heading. */
  headerAction?: ReactNode;
};

// The Steuer-ID is shown in full to authorized Office staff (they must see
// exactly which number is wrong before correcting it). Server-rendered
// only: never logged, never exported.
export function ApplicantTaxSection({ detail, headerAction }: ApplicantTaxSectionProps) {
  return (
    <DetailSection title="Steuer" headerAction={headerAction}>
      <DetailRow label="Steuer-ID" value={displayValue(detail.taxId)} />
      <DetailRow
        label="Steuer-ID bei anderem Arbeitgeber abgegeben und darüber abgerechnet"
        value={displayBoolean(detail.taxIdProvidedToOtherEmployer)}
      />
    </DetailSection>
  );
}
