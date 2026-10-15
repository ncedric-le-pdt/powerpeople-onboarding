import "server-only";
import { redirect } from "next/navigation";
import { readPortalSessionHash } from "@/lib/belehrungen/portal-session";
import { getPortalState } from "@/lib/belehrungen/portal-service";
import { PORTAL_PATHS, type PortalState } from "@/lib/belehrungen/portal-types";

/**
 * Session gate for the portal pages: no or an invalid session (missing
 * cookie, expired or revoked session, revoked/replaced/expired link)
 * redirects to the neutral page and nothing about any employee is read.
 * A database failure is not treated as "invalid".
 */
export async function requirePortalState(): Promise<{ sessionHash: string; state: PortalState }> {
  const sessionHash = await readPortalSessionHash();
  if (!sessionHash) redirect(PORTAL_PATHS.invalid);

  const state = await getPortalState(sessionHash);
  if (!state) redirect(PORTAL_PATHS.invalid);

  return { sessionHash, state };
}
