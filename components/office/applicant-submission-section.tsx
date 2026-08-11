import { DetailSection } from "@/components/office/detail-section";
import { DetailRow } from "@/components/office/detail-row";
import { displayBoolean, displayValue } from "@/lib/office/applicant-detail-labels";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

type ApplicantSubmissionSectionProps = {
  detail: OfficeApplicantDetail;
};

// submitted_at/completed_at already live in the Übersicht section — this
// one covers the declaration-specific fields only, so nothing is shown
// twice.
export function ApplicantSubmissionSection({ detail }: ApplicantSubmissionSectionProps) {
  return (
    <DetailSection title="Einreichung">
      <DetailRow label="Angaben als richtig bestätigt" value={displayBoolean(detail.informationCorrect)} />
      <DetailRow label="Datenschutzhinweis bestätigt" value={displayBoolean(detail.privacyNoticeAcknowledged)} />
      <DetailRow
        label="Dokumentenechtheit bestätigt"
        value={displayBoolean(detail.documentAuthenticityConfirmed)}
      />
      <DetailRow label="Datenschutz-Version" value={displayValue(detail.privacyNoticeVersion)} />
      <DetailRow label="Bestätigt am" value={formatGermanDateTime(detail.declarationsConfirmedAt)} />
    </DetailSection>
  );
}
