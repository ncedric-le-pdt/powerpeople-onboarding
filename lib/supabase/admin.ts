import "server-only";
import { createClient } from "@supabase/supabase-js";
import { getSupabaseInternalUrl } from "@/lib/supabase/urls";

/**
 * Privileged, server-only Supabase client using the secret key.
 * Bypasses Row Level Security — only for trusted server-side writes made
 * before RLS policies exist. The "server-only" import makes any accidental
 * client-bundle import fail at build time; never expose SUPABASE_SECRET_KEY
 * to the browser regardless. Reaches Supabase via the internal URL (see
 * getSupabaseInternalUrl) — a Storage signed URL minted through this
 * client is internal-origin and must be rewritten with toPublicStorageUrl
 * before it's ever returned to a browser.
 */
export function createAdminClient() {
  const supabaseUrl = getSupabaseInternalUrl();
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseSecretKey) {
    throw new Error("Missing required environment variable: SUPABASE_SECRET_KEY");
  }

  return createClient(supabaseUrl, supabaseSecretKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
  });
}
