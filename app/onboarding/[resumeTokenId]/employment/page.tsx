import type { Metadata } from "next";
import { getVerifiedApplicantSession } from "@/lib/applicants/session-verification";
import { OnboardingShell } from "@/components/onboarding/onboarding-shell";
import { EmploymentForm } from "@/components/onboarding/employment-form";
import { getStepById } from "@/lib/onboarding/steps";
import { loadEmploymentDraft } from "@/lib/applicants/profile-service";
import type { EmploymentFormValues } from "@/lib/onboarding/employment-schema";

export const metadata: Metadata = {
  title: "Beschäftigungsangaben | PowerPeople",
};

// Same form-safe boolean → "yes"/"no"/"" conversion already established
// as a private helper in profile-service.ts (not exported — this is a
// small, single-use page-level mapping from EmploymentDraft's real
// boolean to EmploymentFormValues' "yes"/"no"/"" string, not worth
// widening that module's exports for).
function booleanToYesNo(value: boolean | null): string {
  if (value === null) return "";
  return value ? "yes" : "no";
}

export default async function EmploymentPage({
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

  const activeStep = getStepById("employment");
  if (!activeStep) {
    throw new Error("Missing 'employment' step configuration");
  }

  const draft = await loadEmploymentDraft(result.applicantId);

  const initialValues: EmploymentFormValues = {
    currentStatus: draft?.currentStatus ?? "",
    otherCurrentStatus: draft?.otherCurrentStatus ?? "",
    desiredStartDate: draft?.desiredStartDate ?? "",
    hasSecondaryEmployment: booleanToYesNo(draft?.hasSecondaryEmployment ?? null),
    secondaryEmploymentType: draft?.secondaryEmploymentType ?? "",
    secondaryEmploymentOther: draft?.secondaryEmploymentOther ?? "",
    apprenticeshipCompanyName: draft?.apprenticeshipCompanyName ?? "",
  };

  return (
    <OnboardingShell
      currentStep={activeStep}
      furthestReachedStepNumber={result.currentStep}
    >
      <EmploymentForm resumeTokenId={resumeTokenId} initialValues={initialValues} />
    </OnboardingShell>
  );
}
