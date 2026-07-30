import type { ReactNode } from "react";
import { z } from "zod";
import { getVerifiedApplicantSession } from "@/lib/applicants/session-verification";
import { DeniedAccess } from "@/components/onboarding/denied-access";

const resumeTokenIdSchema = z.uuid();

// Shared verification gate for every route under /onboarding/[resumeTokenId].
// Individual pages still re-check the result themselves before doing any
// further work (see session-verification.ts for why) — the point of this
// layout is to stop the *check-and-deny code* from being copy-pasted into
// every step, not to be the sole enforcement point.
export default async function OnboardingLayout({
  params,
  children,
}: {
  params: Promise<{ resumeTokenId: string }>;
  children: ReactNode;
}) {
  const { resumeTokenId } = await params;

  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) {
    return <DeniedAccess />;
  }

  const result = await getVerifiedApplicantSession(parsedResumeTokenId.data);

  if (!result.valid) {
    return <DeniedAccess />;
  }

  return <>{children}</>;
}
