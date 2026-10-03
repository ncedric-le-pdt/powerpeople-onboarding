import { createBrowserClient } from "@supabase/ssr";
import { portalCookieOptions, type AuthPortal } from "@/lib/supabase/portal";

// A browser client must name its portal for the same reason the server
// client does (lib/supabase/portal.ts): otherwise it would read and write
// the other portal's session cookie.
export function createClient(portal: AuthPortal) {
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    { cookieOptions: portalCookieOptions(portal) },
  );
}
