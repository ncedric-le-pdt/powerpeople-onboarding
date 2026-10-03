import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { portalCookieOptions, type AuthPortal } from "@/lib/supabase/portal";
import { getSupabaseInternalUrl } from "@/lib/supabase/urls";

/**
 * A cookie-bound Supabase client for one portal. The portal is required:
 * it selects that portal's own session cookie (see lib/supabase/portal.ts),
 * so Office and Lohn can be signed in side by side in one browser.
 */
export async function createClient(portal: AuthPortal) {
  const cookieStore = await cookies();

  return createServerClient(
    getSupabaseInternalUrl(),
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookieOptions: portalCookieOptions(portal),
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options),
            );
          } catch {
            // `setAll` was called from a Server Component. Ignorable if
            // middleware is responsible for refreshing user sessions.
          }
        },
      },
    },
  );
}
