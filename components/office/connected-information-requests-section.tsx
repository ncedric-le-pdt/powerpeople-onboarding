"use client";

import { ApplicantInformationRequestsSection } from "@/components/office/applicant-information-requests-section";
import { useInformationRequestsState } from "@/components/office/information-requests-state";
import type { OfficeInformationRequestEntry } from "@/lib/office/information-request-service";

/** The request section showing the newest known history (server render or the last action's result). */
export function ConnectedInformationRequestsSection({
  applicantId,
  fallback,
  canRequest,
}: {
  applicantId: string;
  fallback: OfficeInformationRequestEntry[];
  canRequest: boolean;
}) {
  const { snapshot } = useInformationRequestsState();
  return (
    <ApplicantInformationRequestsSection applicantId={applicantId} requests={snapshot?.requests ?? fallback} canRequest={canRequest} />
  );
}
