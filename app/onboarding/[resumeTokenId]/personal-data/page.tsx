import type { Metadata } from "next";
import { getVerifiedApplicantSession } from "@/lib/applicants/session-verification";
import { OnboardingShell } from "@/components/onboarding/onboarding-shell";
import { PersonalDataForm } from "@/components/onboarding/personal-data-form";
import { getStepById } from "@/lib/onboarding/steps";
import { loadPersonalDataDraft } from "@/lib/applicants/profile-service";
import type { PersonalDataFormValues } from "@/lib/onboarding/personal-data-schema";
import {
  resolveLegacyGenderValue,
  resolveLegacyMaritalStatusValue,
} from "@/lib/onboarding/personal-data-options";

export const metadata: Metadata = {
  title: "Persönliche Angaben | PowerPeople",
};

export default async function PersonalDataPage({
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

  const activeStep = getStepById("personal-data");
  if (!activeStep) {
    throw new Error("Missing 'personal-data' step configuration");
  }

  const draft = await loadPersonalDataDraft(result.applicantId);

  const initialValues: PersonalDataFormValues = {
    firstName: draft?.firstName ?? "",
    lastName: draft?.lastName ?? "",
    dateOfBirth: draft?.dateOfBirth ?? "",
    placeOfBirth: draft?.placeOfBirth ?? "",
    countryOfBirth: draft?.countryOfBirth ?? "",
    nationality: draft?.nationality ?? "",
    salutation: draft?.salutation ?? "",
    gender: resolveLegacyGenderValue(draft?.gender ?? ""),
    maritalStatus: resolveLegacyMaritalStatusValue(draft?.maritalStatus ?? ""),
    branch: draft?.branch ?? "",
  };

  return (
    <OnboardingShell
      currentStep={activeStep}
      furthestReachedStepNumber={result.currentStep}
    >
      <PersonalDataForm resumeTokenId={resumeTokenId} initialValues={initialValues} />
    </OnboardingShell>
  );
}
