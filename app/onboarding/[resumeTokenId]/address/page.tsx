import type { Metadata } from "next";
import { getVerifiedApplicantSession } from "@/lib/applicants/session-verification";
import { OnboardingShell } from "@/components/onboarding/onboarding-shell";
import { AddressForm } from "@/components/onboarding/address-form";
import { getStepById } from "@/lib/onboarding/steps";
import { loadAddressDraft } from "@/lib/applicants/profile-service";
import type { AddressFormValues } from "@/lib/onboarding/address-schema";

export const metadata: Metadata = {
  title: "Adresse und Kontakt | PowerPeople",
};

export default async function AddressPage({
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

  const activeStep = getStepById("address");
  if (!activeStep) {
    throw new Error("Missing 'address' step configuration");
  }

  const draft = await loadAddressDraft(result.applicantId);

  const initialValues: AddressFormValues = {
    street: draft?.street ?? "",
    houseNumber: draft?.houseNumber ?? "",
    addressAddition: draft?.addressAddition ?? "",
    postalCode: draft?.postalCode ?? "",
    city: draft?.city ?? "",
    country: draft?.country ?? "",
    contactPhone: draft?.contactPhone ?? "",
  };

  return (
    <OnboardingShell
      currentStep={activeStep}
      furthestReachedStepNumber={result.currentStep}
    >
      <AddressForm
        resumeTokenId={resumeTokenId}
        email={draft?.email ?? null}
        initialValues={initialValues}
      />
    </OnboardingShell>
  );
}
