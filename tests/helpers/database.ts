import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { assertSafeTestEnvironment } from "./environment";

// No client is constructed at module load — assertSafeTestEnvironment()
// runs fresh every time these factories are called, so importing this
// module has zero side effects and never itself requires test env vars
// to be present (only calling one of these functions does).

/**
 * Privileged (service-role) test client — bypasses RLS, exactly like
 * lib/supabase/admin.ts's real client does. Only ever points at the
 * dedicated TEST_SUPABASE_URL project; never the app's own project.
 */
export function createTestServiceRoleClient(): SupabaseClient {
  const { supabaseUrl, serviceRoleKey } = assertSafeTestEnvironment();
  return createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/**
 * Anonymous (RLS-subject) test client — for tests that need to verify
 * RLS actually blocks something, as opposed to the service-role client
 * which bypasses RLS entirely.
 */
export function createTestAnonClient(): SupabaseClient {
  const { supabaseUrl, anonKey } = assertSafeTestEnvironment();
  return createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
