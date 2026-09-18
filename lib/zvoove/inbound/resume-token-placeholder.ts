import "server-only";
import { generateResumeToken, hashResumeToken } from "@/lib/applicants/tokens";

/**
 * Generates a structural placeholder for `applicants.resume_token_hash`
 * — satisfying that column's NOT NULL + UNIQUE constraint for a
 * Zvoove-imported applicant that must NOT yet have a usable
 * resume/invitation credential.
 *
 * This is deliberately NOT a real resume token. The raw value is
 * generated with the exact same cryptographic primitives as the normal
 * self-service token (for consistency of the column's data shape
 * across every creation path) and is discarded the instant its hash is
 * computed — it is never returned, stored, logged, or communicated
 * anywhere. Callers must also leave `applicants.resume_token_id` NULL
 * alongside this hash, so no `/onboarding/[resumeTokenId]` URL can ever
 * be constructed for it. T6 (not implemented here) is the exclusive
 * owner of the first genuinely usable invitation credential, via the
 * existing `create_applicant_reminder_recovery_token` /
 * `consume_applicant_recovery_token` mechanism — the latter already
 * unconditionally rotates `resume_token_hash`/`resume_token_id` onto a
 * real, usable pair as a side effect of consuming a recovery token,
 * regardless of what this placeholder value was.
 */
export function generateResumeTokenPlaceholderHash(): string {
  const discardedRawToken = generateResumeToken();
  return hashResumeToken(discardedRawToken);
}
