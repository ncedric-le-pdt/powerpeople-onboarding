import type { BrowserContext } from "@playwright/test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createSyntheticApplicant, type CreatedApplicant } from "../applicant-fixtures";

const RESUME_TOKEN_COOKIE_NAME = "pp_onboarding_v1";

/**
 * Sets the ordinary pp_onboarding_v1 session cookie directly, without
 * going through /start's real form submission. Used by specs that need
 * an applicant already logged in at a specific onboarding state
 * (Ticket 5.12.5 section 8's "focused specs rather than repeating the
 * entire journey") — the cookie itself is the exact same artifact
 * app/start/actions.ts's real redirect path sets, so every page this
 * session then visits is exercised through its real, unmodified
 * session-verification path (lib/applicants/session-verification.ts),
 * not a bypass of it.
 */
export async function loginAsApplicant(
  context: BrowserContext,
  baseURL: string,
  resumeToken: string,
): Promise<void> {
  await context.addCookies([
    {
      name: RESUME_TOKEN_COOKIE_NAME,
      value: resumeToken,
      url: baseURL,
    },
  ]);
}

/**
 * Creates one synthetic applicant via the real create_applicant_session
 * RPC (never a direct INSERT — see applicant-fixtures.ts) and logs the
 * browser context in as that applicant in one call. The returned
 * applicantId must still be passed to the test's `tracker.track()` by
 * the caller — this helper does not track it itself, so every spec
 * stays explicit about exactly which synthetic rows it created.
 */
export async function createAndLoginApplicant(
  context: BrowserContext,
  client: SupabaseClient,
  baseURL: string,
  overrides?: { email?: string; phone?: string },
): Promise<CreatedApplicant> {
  const applicant = await createSyntheticApplicant(client, overrides);
  await loginAsApplicant(context, baseURL, applicant.resumeToken);
  return applicant;
}
