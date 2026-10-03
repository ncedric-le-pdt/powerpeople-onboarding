import { createServerClient } from "@supabase/ssr";
import { isAuthSessionMissingError } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";
import { portalCookieOptions, portalForPathname } from "@/lib/supabase/portal";
import { getSupabaseInternalUrl } from "@/lib/supabase/urls";

// This fork renames middleware.ts to proxy.ts (no middleware.md exists
// anywhere in node_modules/next/dist/docs, only proxy.md) — same
// mechanism, same execution model, new file name and export name.

const OFFICE_LOGIN_PATH = "/office/login";
const LOHN_LOGIN_PATH = "/lohn/login";

function isProtectedOfficePath(pathname: string): boolean {
  return pathname.startsWith("/office") && pathname !== OFFICE_LOGIN_PATH;
}

function isProtectedLohnPath(pathname: string): boolean {
  return pathname.startsWith("/lohn") && pathname !== LOHN_LOGIN_PATH;
}

/**
 * Optimistic check only: redirects an unauthenticated visitor away from
 * a protected /office/* or /lohn/* route before it renders. This is NOT the
 * authorization check — it never looks at office_users, only "is there a
 * valid (refreshed) Supabase session at all". lib/office/session.ts's
 * verifyOfficeSession() is the authoritative gate, called independently
 * on every protected request regardless of what happens here.
 *
 * The getUser() call below is the documented @supabase/ssr session-
 * refresh pattern (see node_modules/@supabase/ssr/README.md, "the
 * middleware pattern") — it validates the JWT against the Auth server
 * and, if needed, refreshes it, writing the refreshed cookies onto the
 * response via the `setAll` bridge. This is deliberately not a raw
 * cookie-presence check.
 */
export async function proxy(request: NextRequest) {
  let response = NextResponse.next({ request });

  // Office and Lohn keep their sessions in separate cookies (see
  // lib/supabase/portal.ts), so this request only ever looks at, and only
  // ever refreshes, the cookie of the portal it is addressed to.
  const portal = portalForPathname(request.nextUrl.pathname);
  if (!portal) {
    return response;
  }

  const supabase = createServerClient(
    getSupabaseInternalUrl(),
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookieOptions: portalCookieOptions(portal),
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options),
          );
        },
      },
    },
  );

  // No logic between createServerClient and getUser() — see the
  // @supabase/ssr README's own warning: anything in between can make
  // users randomly logged out by interfering with the refresh.
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  // Diagnostic only — proxy stays optimistic and never becomes the
  // authorization layer (that's verifyOfficeSession(), see
  // lib/office/session.ts). isAuthSessionMissingError just means "no
  // session", which is the ordinary logged-out case for a public/login
  // request through this same matcher; anything else (Auth service
  // errors, network failures) is unexpected and worth surfacing in logs
  // to help diagnose session-refresh issues, without blocking or
  // altering the redirect decision below.
  if (error && !isAuthSessionMissingError(error)) {
    console.error("Proxy: Supabase auth.getUser() failed, code:", error.code);
  }

  if (!user && portal === "office" && isProtectedOfficePath(request.nextUrl.pathname)) {
    return NextResponse.redirect(new URL(OFFICE_LOGIN_PATH, request.url));
  }

  // The same optimistic redirect for the separate Lohn area. Whether a
  // signed-in visitor is actually a Lohn user is decided by
  // verifyLohnSession() (lib/lohn/session.ts), never here.
  if (!user && portal === "lohn" && isProtectedLohnPath(request.nextUrl.pathname)) {
    return NextResponse.redirect(new URL(LOHN_LOGIN_PATH, request.url));
  }

  return response;
}

export const config = {
  matcher: ["/office/:path*", "/lohn/:path*"],
};
