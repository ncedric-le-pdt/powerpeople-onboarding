import { DetailSection } from "@/components/office/detail-section";
import { DetailRow } from "@/components/office/detail-row";
import { displayBoolean } from "@/lib/office/applicant-detail-labels";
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
      {/* Mannheim pilot ticket: label shortened from "Datenschutz-Version"
          to "Datenschutz", and the value no longer renders the raw
          internal version string (PRIVACY_NOTICE_VERSION is a dev
          placeholder — see lib/config/onboarding-legal.ts) since that's
          development/versioning information, not something meant for
          Office. detail.privacyNoticeVersion itself is untouched (still
          on the DTO, still whatever the DB stores) — only its display
          changed, to the same Ja/Nein presence convention already used
          by every other row in this section. */}
      <DetailRow label="Datenschutz" value={displayBoolean(detail.privacyNoticeVersion !== null)} />
      <DetailRow label="Bestätigt am" value={formatGermanDateTime(detail.declarationsConfirmedAt)} />
    </DetailSection>
  );
}
