import { DetailSection } from "@/components/office/detail-section";
import { DetailRow } from "@/components/office/detail-row";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

type ApplicantOverviewSectionProps = {
  detail: OfficeApplicantDetail;
};

// Status, progress, and last activity are already prominent in the page
// header (ApplicantDetailHeader) — this section covers the identity/
// timeline fields that aren't, rather than repeating them.
export function ApplicantOverviewSection({ detail }: ApplicantOverviewSectionProps) {
  return (
    <DetailSection title="Übersicht">
      <DetailRow label="Bewerber-ID" value={detail.applicantId} />
      <DetailRow label="Erstellt am" value={formatGermanDateTime(detail.createdAt)} />
      <DetailRow label="Eingereicht am" value={formatGermanDateTime(detail.submittedAt)} />
      <DetailRow label="Abgeschlossen am" value={formatGermanDateTime(detail.completedAt)} />
    </DetailSection>
  );
}
