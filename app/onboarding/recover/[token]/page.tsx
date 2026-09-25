import type { Metadata } from "next";
import { Card } from "@/components/ui/card";
import { ContinueRecoveryButton } from "@/components/onboarding/continue-recovery-button";
import { continueRecoveryAction } from "./actions";

export const metadata: Metadata = {
  title: "Onboarding fortsetzen | PowerPeople",
};

/**
 * Confirmation/interstitial page for a recovery or invitation magic
 * link — deliberately does nothing but render this page on GET: no
 * database read, no token validation, no consumption, no cookie, no
 * applicant mutation of any kind. The token from the URL is only ever
 * bound into the "Onboarding fortsetzen" button's Server Action below;
 * it is never looked up, never displayed, and this page's rendering is
 * completely identical regardless of whether the token is valid,
 * expired, already consumed, or malformed — the same neutral posture
 * this app already applies to every other recovery-related response.
 *
 * This is the fix for the link being one-time-use on a bare GET: an
 * email-security scanner, a mail client's link preview, or the same
 * link opened more than once can now visit this page any number of
 * times with zero effect. Only the applicant's own deliberate click
 * below ever calls continueRecoveryAction (see actions.ts), which is
 * the sole place the token is actually consumed.
 */
export default async function RecoverTokenPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const boundContinueRecoveryAction = continueRecoveryAction.bind(null, token);

  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-6 bg-brand-bg-secondary px-4 py-10 sm:px-6 sm:py-16 lg:px-8">
      <Card className="w-full max-w-md text-center">
        <h1 className="text-xl font-bold text-brand-charcoal sm:text-2xl">
          Onboarding fortsetzen
        </h1>
        <p className="mt-2 text-sm text-brand-muted">
          Klicken Sie auf „Onboarding fortsetzen“, um Ihren Vorgang zu öffnen.
        </p>
        <div className="mt-6">
          <ContinueRecoveryButton action={boundContinueRecoveryAction} />
        </div>
      </Card>
    </main>
  );
}
