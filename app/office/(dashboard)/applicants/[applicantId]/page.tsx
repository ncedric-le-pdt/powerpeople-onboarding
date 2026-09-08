import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ApplicantDetailHeader } from "@/components/office/applicant-detail-header";
import { ApplicantWorkflowSection } from "@/components/office/applicant-workflow-section";
import { ApplicantOverviewSection } from "@/components/office/applicant-overview-section";
import { ApplicantPersonalDataSection } from "@/components/office/applicant-personal-data-section";
import { ApplicantAddressSection } from "@/components/office/applicant-address-section";
import { ApplicantEmploymentSection } from "@/components/office/applicant-employment-section";
import { ApplicantBankTaxSection } from "@/components/office/applicant-bank-tax-section";
import { ApplicantAdditionalInfoSection } from "@/components/office/applicant-additional-info-section";
import { ApplicantDocumentsSection } from "@/components/office/applicant-documents-section";
import { ApplicantSubmissionSection } from "@/components/office/applicant-submission-section";
import { getOfficeApplicantDetail } from "@/lib/office/applicant-detail-service";
import { getOfficeApplicantDocumentHistory } from "@/lib/office/document-review-service";
import { getOfficeApplicantWorkflow, getOfficeApplicantWorkflowHistory } from "@/lib/office/applicant-workflow-service";
import { resolveOfficeBranch } from "@/lib/office/session";

export const metadata: Metadata = {
  title: "Bewerber:in | PowerPeople Office",
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type OfficeApplicantDetailPageProps = {
  params: Promise<{ applicantId: string }>;
};

// Server Component only. applicantId is validated as a UUID *before*
// calling the service — an invalid value never reaches
// getOfficeApplicantDetail()/the RPC layer at all, matching the
// "invalid UUID renders not-found without an unnecessary RPC call"
// requirement. A syntactically valid but unknown UUID is a separate,
// later not-found case: getOfficeApplicantDetail() itself distinguishes
// that from an infrastructure failure (see its own doc comment) —
// { status: "not_found" } here calls notFound(), while a thrown error
// is deliberately left uncaught so it propagates to the existing
// app/office/error.tsx boundary, exactly like every other Office route.
export default async function OfficeApplicantDetailPage({ params }: OfficeApplicantDetailPageProps) {
  const { applicantId } = await params;

  if (!UUID_PATTERN.test(applicantId)) {
    notFound();
  }

  // layout.tsx is the single place that decides whether this request may
  // reach this page at all (its own verifyOfficeSession() call, which
  // uses the stronger getUser() check). This call resolves only the
  // authorized user's branch — see resolveOfficeBranch()'s own comment
  // for why it deliberately uses getSession() rather than calling
  // verifyOfficeSession() a second time here. If verification fails,
  // layout.tsx has already redirected instead of rendering this page,
  // so this branch is unreachable in practice.
  const session = await resolveOfficeBranch();
  if (!session.valid) {
    return null;
  }

  const result = await getOfficeApplicantDetail(applicantId, session.branch);

  if (result.status === "not_found") {
    notFound();
  }

  const { detail } = result;
  const history = await getOfficeApplicantDocumentHistory(applicantId, session.branch);
  const [workflow, workflowHistory] = await Promise.all([
    getOfficeApplicantWorkflow(applicantId, session.branch),
    getOfficeApplicantWorkflowHistory(applicantId, session.branch),
  ]);

  return (
    <div className="flex flex-col gap-6">
      <ApplicantDetailHeader detail={detail} />
      <ApplicantWorkflowSection applicantId={applicantId} workflow={workflow} history={workflowHistory} />
      <ApplicantOverviewSection detail={detail} />
      <ApplicantPersonalDataSection detail={detail} />
      <ApplicantAddressSection detail={detail} />
      <ApplicantEmploymentSection detail={detail} />
      <ApplicantBankTaxSection detail={detail} />
      <ApplicantAdditionalInfoSection detail={detail} />
      <ApplicantDocumentsSection applicantId={applicantId} documents={detail.documents} history={history} />
      <ApplicantSubmissionSection detail={detail} />
    </div>
  );
}
