import type { Metadata } from "next";
import { getVerifiedApplicantSession } from "@/lib/applicants/session-verification";
import { OnboardingShell } from "@/components/onboarding/onboarding-shell";
import { AdditionalInfoForm } from "@/components/onboarding/additional-info-form";
import { getStepById } from "@/lib/onboarding/steps";
import { loadAdditionalInfoDraft } from "@/lib/applicants/profile-service";
import type { AdditionalInfoFormValues } from "@/lib/onboarding/additional-info-schema";

export const metadata: Metadata = {
  title: "Weitere Angaben | PowerPeople",
};

export default async function AdditionalInfoPage({
  params,
}: {
  params: Promise<{ resumeTokenId: string }>;
}) {
  const { resumeTokenId } = await params;

  // layout.tsx is the single place that decides access; this call is
  // deduped by React's cache() (see session-verification.ts) and exists
  // only so TypeScript can narrow `result` to the valid-session shape.
  // If verification fails, layout.tsx has already rendered DeniedAccess
  // instead of this page, so this branch is unreachable in practice.
  const result = await getVerifiedApplicantSession(resumeTokenId);
  if (!result.valid) {
    return null;
  }

  const activeStep = getStepById("additional-info");
  if (!activeStep) {
    throw new Error("Missing 'additional-info' step configuration");
  }

  const draft = await loadAdditionalInfoDraft(result.applicantId);

  const initialValues: AdditionalInfoFormValues = {
    healthInsuranceType: draft?.healthInsuranceType ?? "",
    healthInsuranceProviderName: draft?.healthInsuranceProviderName ?? "",
    emergencyFirstName: draft?.emergencyFirstName ?? "",
    emergencyLastName: draft?.emergencyLastName ?? "",
    emergencyRelationship: draft?.emergencyRelationship ?? "",
    emergencyPhone: draft?.emergencyPhone ?? "",
    isEuCitizen: draft?.isEuCitizen ?? "",
    hasResidencePermit: draft?.hasResidencePermit ?? "",
    hasWorkPermit: draft?.hasWorkPermit ?? "",
    permitValidUntil: draft?.permitValidUntil ?? "",
  };

  return (
    <OnboardingShell
      currentStep={activeStep}
      furthestReachedStepNumber={result.currentStep}
    >
      <AdditionalInfoForm resumeTokenId={resumeTokenId} initialValues={initialValues} />
    </OnboardingShell>
  );
}
