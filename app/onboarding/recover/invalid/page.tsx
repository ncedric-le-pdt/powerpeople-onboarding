import type { Metadata } from "next";
import { DeniedAccess } from "@/components/onboarding/denied-access";

export const metadata: Metadata = {
  title: "Onboarding | PowerPeople",
};

// Neutral landing for every recovery-link consumption failure (invalid,
// expired, already-consumed, or malformed token) — reuses the same
// DeniedAccess component already shown for an unusable onboarding
// session, so a recovery-link failure looks identical to any other
// "session not available" denial rather than inventing a second wording.
export default function InvalidRecoveryLinkPage() {
  return <DeniedAccess />;
}
