import "server-only";
import { createClient } from "@supabase/supabase-js";

/**
 * Privileged, server-only Supabase client using the secret key.
 * Bypasses Row Level Security — only for trusted server-side writes made
 * before RLS policies exist. The "server-only" import makes any accidental
 * client-bundle import fail at build time; never expose SUPABASE_SECRET_KEY
 * to the browser regardless.
 */
export function createAdminClient() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl) {
    throw new Error("Missing required environment variable: NEXT_PUBLIC_SUPABASE_URL");
  }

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
