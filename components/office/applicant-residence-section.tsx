import { DetailSection } from "@/components/office/detail-section";
import { DetailRow } from "@/components/office/detail-row";
import { formatGermanDateOnly } from "@/lib/office/applicant-detail-labels";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

type ApplicantResidenceSectionProps = {
  detail: OfficeApplicantDetail;
};

// The derived EU status itself is deliberately not displayed — it follows
// from the nationality shown under Persönlich. Only the permit rows
// remain, and the whole section is omitted when there is nothing to show
// (EU, still-undetermined, or a non-EU applicant without any permit date).
//
// Permit rows keep the existing rule (same as
// lib/applicants/review-service.ts's buildAdditionalInfoSection): they
// only ever apply to a confirmed non-EU applicant (isEuCitizen === false),
// and each date row is shown only when it actually has a value — both
// permits are optional/non-blocking, so a non-EU applicant may genuinely
// have supplied neither, one, or both dates. Display only: no validity
// or expiry evaluation.
export function ApplicantResidenceSection({ detail }: ApplicantResidenceSectionProps) {
  if (detail.isEuCitizen !== false || (!detail.residencePermitValidUntil && !detail.workPermitValidUntil)) {
    return null;
  }

  return (
    <DetailSection title="Aufenthalt">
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
