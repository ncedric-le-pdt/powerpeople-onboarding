import "server-only";
import { isBranch, type Branch } from "@/lib/data/branches";

/**
 * The mailbox of each Niederlassung for internal notifications. Server-only
 * and fixed: never taken from a request, and there is no fallback address.
 * The Record type makes a new branch without a mailbox a compile error.
 */
const BRANCH_NOTIFICATION_RECIPIENTS: Record<Branch, string> = {
  Mannheim: "mannheim@power-people.eu",
  Berlin: "berlin@power-people.eu",
  Hannover: "hannover@power-people.eu",
  Stuttgart: "stuttgart@power-people.eu",
  Frankfurt: "frankfurt@power-people.eu",
  Hamburg: "hamburg@power-people.eu",
};

export function resolveBranchNotificationRecipient(branch: string): string | null {
  return isBranch(branch) ? BRANCH_NOTIFICATION_RECIPIENTS[branch] : null;
}
