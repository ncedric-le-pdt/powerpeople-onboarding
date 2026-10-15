"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { openPortalSession } from "@/lib/belehrungen/portal-service";
import { PORTAL_SESSION_COOKIE, portalCookieSecure } from "@/lib/belehrungen/portal-session";
import { PORTAL_PATHS } from "@/lib/belehrungen/portal-types";

/**
 * The only place an invitation token is consumed. It exchanges the token
 * for an opaque server-side session (HttpOnly cookie) and redirects to a
 * URL that no longer contains the token, so the token does not stay in the
 * address bar, history or any Referer header. Runs on the employee's
 * deliberate click, never on the bare GET (mail scanners and previews
 * fetch the link without effect).
 */
export async function startPortalAction(token: string): Promise<never> {
  let result;
  try {
    result = await openPortalSession(token);
  } catch {
    redirect(`${PORTAL_PATHS.invalid}?grund=fehler`);
  }

  if (result.outcome !== "created") {
    redirect(`${PORTAL_PATHS.invalid}?grund=${result.outcome === "expired" ? "abgelaufen" : "ungueltig"}`);
  }

  (await cookies()).set(PORTAL_SESSION_COOKIE, result.sessionId, {
    httpOnly: true,
    secure: portalCookieSecure(),
    sameSite: "lax",
    path: "/belehrungen",
    expires: result.expiresAt,
  });
  redirect(PORTAL_PATHS.landing);
}
