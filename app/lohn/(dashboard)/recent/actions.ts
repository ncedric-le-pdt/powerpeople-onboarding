"use server";

import { verifyLohnSession } from "@/lib/lohn/session";
import {
  closeLohnInformationRequest,
  resolveLohnRequirement,
  type LohnRequirementResolution,
  type LohnResolveRequirementResult,
} from "@/lib/lohn/review-service";

const NOT_AUTHORIZED_ERROR_MESSAGE = "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.";

// Every action re-verifies the Lohn session itself (a Server Action is its own endpoint). The Lohn user id handed to
// the database always comes from that verified session; the database derives the branch from it and refuses an
// applicant of another branch, an Office identity and anything that is not an outstanding requirement.

function isResolution(value: string): value is LohnRequirementResolution {
  return value === "not_required" || value === "done_externally";
}

export async function resolveRequirementAction(
  applicantId: string,
  requirementId: string,
  resolution: string,
  reason: string,
): Promise<LohnResolveRequirementResult> {
  const session = await verifyLohnSession();
  if (!session.valid || !isResolution(resolution)) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  return resolveLohnRequirement(session.userId, applicantId, requirementId, resolution, reason);
}

export async function closeInformationRequestAction(
  applicantId: string,
  requestId: string,
  resolution: string,
  reason: string,
): Promise<LohnResolveRequirementResult> {
  const session = await verifyLohnSession();
  if (!session.valid || !isResolution(resolution)) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }
  return closeLohnInformationRequest(session.userId, applicantId, requestId, resolution, reason);
}
