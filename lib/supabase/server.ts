import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { getSupabaseInternalUrl } from "@/lib/supabase/urls";

export async function createClient() {
  const cookieStore = await cookies();

  return createServerClient(
    getSupabaseInternalUrl(),
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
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
