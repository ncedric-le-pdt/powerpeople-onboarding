import type { Metadata } from "next";
import { getVerifiedApplicantSession } from "@/lib/applicants/session-verification";
import { OnboardingShell } from "@/components/onboarding/onboarding-shell";
import { BankDetailsForm } from "@/components/onboarding/bank-details-form";
import { getStepById } from "@/lib/onboarding/steps";
import { loadBankDetailsDraft } from "@/lib/applicants/profile-service";
import type { BankDetailsFormValues } from "@/lib/onboarding/bank-details-schema";
import { initialBankLookupSeed } from "@/lib/bank/resolve";

export const metadata: Metadata = {
  title: "Bank- und Steuerangaben | PowerPeople",
};

export default async function BankTaxPage({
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

  const activeStep = getStepById("bank-tax");
  if (!activeStep) {
    throw new Error("Missing 'bank-tax' step configuration");
  }

  const draft = await loadBankDetailsDraft(result.applicantId);

  const initialValues: BankDetailsFormValues = {
    accountHolder: draft?.accountHolder ?? "",
    iban: draft?.iban ?? "",
    taxId: draft?.taxId ?? "",
    // Unanswered (null) stays "" so the select shows its placeholder - never "no".
    taxIdProvidedToOtherEmployer:
      draft?.taxIdProvidedToOtherEmployer == null
        ? ""
        : draft.taxIdProvidedToOtherEmployer
          ? "yes"
          : "no",
    socialSecurityNumber: draft?.socialSecurityNumber ?? "",
  };

  return (
    <OnboardingShell
      currentStep={activeStep}
      furthestReachedStepNumber={result.currentStep}
    >
      <BankDetailsForm
        resumeTokenId={resumeTokenId}
        initialValues={initialValues}
        initialBankLookup={initialBankLookupSeed(
          draft?.iban ?? null,
          draft?.bankIdentification ?? null,
        )}
      />
    </OnboardingShell>
  );
}
