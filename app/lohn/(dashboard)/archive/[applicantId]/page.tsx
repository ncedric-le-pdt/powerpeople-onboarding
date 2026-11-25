import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ApplicantDetailHeader } from "@/components/office/applicant-detail-header";
import { ApplicantOverviewSection } from "@/components/office/applicant-overview-section";
import { ApplicantPersonalDataSection } from "@/components/office/applicant-personal-data-section";
import { ApplicantAddressSection } from "@/components/office/applicant-address-section";
import { ApplicantResidenceSection } from "@/components/office/applicant-residence-section";
import { ApplicantBankSection } from "@/components/office/applicant-bank-section";
import { ApplicantTaxSection } from "@/components/office/applicant-tax-section";
import { ApplicantEmploymentSection } from "@/components/office/applicant-employment-section";
import { LohnArchiveLifecycleSection } from "@/components/lohn/lohn-archive-lifecycle";
import { RestoreApplicantButton } from "@/components/office/restore-applicant-button";
import { formatApplicantName } from "@/lib/office/applicant-labels";
import { LohnArchivedDocumentsSection } from "@/components/lohn/lohn-archived-documents";
import { LOHN_ARCHIVE_PATH, getLohnArchivedApplicantDetail } from "@/lib/lohn/archive-service";
import { isValidLohnUuid } from "@/lib/lohn/review-service";
import { resolveLohnUser } from "@/lib/lohn/session";

export const metadata: Metadata = {
  title: "Bewerber:in im Archiv | PowerPeople Lohn",
};

type LohnArchivedApplicantPageProps = {
  params: Promise<{ applicantId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const BACK_LABELS: Record<string, string> = {
  retention: "Zurück zur Aufbewahrung",
  deletion_review: "Zurück zur Löschprüfung",
};

// Server Component only. An invalid UUID never reaches the database. The RPC is the authorization boundary:
// it resolves the caller's branch from lohn_users and answers "not found" identically for a missing applicant,
// an applicant that is not archived and another branch's applicant. Wiederherstellen is the only action here. Bank and tax data are
// returned by the database only after that check and shown here in full (like Office); the social-security
// number is not returned. The archive tables never carry these values.
export default async function LohnArchivedApplicantPage({ params, searchParams }: LohnArchivedApplicantPageProps) {
  const { applicantId } = await params;
  if (!isValidLohnUuid(applicantId)) {
    notFound();
  }

  const user = await resolveLohnUser();
  if (!user.valid) {
    return null;
  }

  const result = await getLohnArchivedApplicantDetail(user.userId, applicantId);
  if (result.status === "not_found") {
    notFound();
  }
  const { archive, detail, documents } = result.applicant;

  // The back link returns to the view the person was opened from (the tables link without it: derive from the stage).
  const rawFrom = (await searchParams).from;
  const from = Array.isArray(rawFrom) ? rawFrom[0] : rawFrom;
  const view = from === "retention" || from === "deletion_review" ? from : archive.lifecycleStage;
  const backLink = {
    href: view === "archive" ? LOHN_ARCHIVE_PATH : `${LOHN_ARCHIVE_PATH}?view=${view}`,
    label: BACK_LABELS[view] ?? "Zurück zum Archiv",
  };

  return (
    <div className="flex flex-col gap-6">
      <ApplicantDetailHeader detail={detail} backLink={backLink} />
      <div className="flex justify-end">
        <RestoreApplicantButton
          variant="detail"
          redirectTo={LOHN_ARCHIVE_PATH}
          applicantId={applicantId}
          applicantName={formatApplicantName(detail.firstName, detail.lastName)}
        />
      </div>
      <LohnArchiveLifecycleSection item={archive} />
      <ApplicantOverviewSection detail={detail} />
      <ApplicantPersonalDataSection detail={detail} />
      <ApplicantAddressSection detail={detail} />
      <ApplicantBankSection detail={detail} />
      {detail.isEuCitizen === false ? <ApplicantResidenceSection detail={detail} /> : null}
      <ApplicantEmploymentSection detail={detail} />
      <ApplicantTaxSection detail={detail} />
      <LohnArchivedDocumentsSection documents={documents} />
    </div>
  );
}
