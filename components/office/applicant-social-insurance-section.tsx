import type { ReactNode } from "react";
import { DetailSection } from "@/components/office/detail-section";
import { DetailRow } from "@/components/office/detail-row";
import {
  displayValue,
  formatInsuranceStatusLabel,
  formatInsuranceTypeLabel,
} from "@/lib/office/applicant-detail-labels";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

type ApplicantSocialInsuranceSectionProps = {
  detail: OfficeApplicantDetail;
  /** Staff Bearbeiten control, rendered next to the heading. */
  headerAction?: ReactNode;
};

// socialSecurityNumber is deliberately shown in full (Ticket P1-A2):
// authorized Office staff need the actual value for HR/payroll
// processing. It is rendered only here — never exported or logged.
export function ApplicantSocialInsuranceSection({ detail, headerAction }: ApplicantSocialInsuranceSectionProps) {
  return (
    <DetailSection title="Versicherung" headerAction={headerAction}>
      <DetailRow label="Sozialversicherungsnummer" value={displayValue(detail.socialSecurityNumber)} />
      <DetailRow label="Versicherungsart" value={formatInsuranceTypeLabel(detail.insuranceType)} />
      <DetailRow label="Versicherungsstatus" value={formatInsuranceStatusLabel(detail.insuranceStatus)} />
      <DetailRow label="Krankenkasse" value={displayValue(detail.providerName)} />
    </DetailSection>
  );
}
