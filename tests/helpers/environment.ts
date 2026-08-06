// Fail-closed safety guard for database/RPC integration tests. No
// module-level side effects — nothing here reads or validates anything
// until assertSafeTestEnvironment() is actually called by a test.
//
// Deliberately does NOT fall back to NODE_ENV === "test" (NODE_ENV is
// set by too many tools, for too many unrelated reasons, to ever be
// trusted as a "yes, it is safe to run destructive database
// mutations" signal on its own).

export type TestEnvironmentConfig = {
  supabaseUrl: string;
  serviceRoleKey: string;
  anonKey: string;
};

export class UnsafeTestEnvironmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeTestEnvironmentError";
  }
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * Throws unless every explicit test-only marker is present. Call this
 * at the start of every integration test (or in a `beforeAll`) — never
 * cache its result across test files, since env vars could differ
 * between processes in CI.
 *
 * Three independent checks, all required:
 *   1. TEST_ENVIRONMENT must be exactly "true" — the explicit,
 *      unambiguous opt-in this ticket requires.
 *   2. TEST_SUPABASE_URL / TEST_SUPABASE_SERVICE_ROLE_KEY /
 *      TEST_SUPABASE_ANON_KEY must all be set. These are a completely
 *      separate variable namespace from the app's own
 *      NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SECRET_KEY /
 *      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY — production code never
 *      reads the TEST_ names, and this helper never reads the app's
 *      names as a fallback, so there is no path by which a missing
 *      test config silently "succeeds" using real credentials.
 *   3. TEST_SUPABASE_URL must not be the same origin as
 *      NEXT_PUBLIC_SUPABASE_URL, when the latter happens to be present
 *      in the environment — guards against the most likely real
 *      mistake (copy-pasting the app's own project URL into
 *      .env.test.local).
 */
export function assertSafeTestEnvironment(): TestEnvironmentConfig {
  if (process.env.TEST_ENVIRONMENT !== "true") {
    throw new UnsafeTestEnvironmentError(
      'TEST_ENVIRONMENT must be explicitly set to "true" to run database/RPC integration tests. ' +
        "See .env.example for the full test-environment variable contract.",
    );
  }

  const supabaseUrl = process.env.TEST_SUPABASE_URL;
  const serviceRoleKey = process.env.TEST_SUPABASE_SERVICE_ROLE_KEY;
  const anonKey = process.env.TEST_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !serviceRoleKey || !anonKey) {
    throw new UnsafeTestEnvironmentError(
      "TEST_SUPABASE_URL, TEST_SUPABASE_SERVICE_ROLE_KEY, and TEST_SUPABASE_ANON_KEY must all be set " +
        "to run database/RPC integration tests. This project has no isolated local Supabase stack " +
        "checked in (no supabase/config.toml) — point these at a dedicated Supabase test project, " +
        "never at the project linked via `supabase link`.",
    );
  }

  try {
    new URL(supabaseUrl);
  } catch {
    throw new UnsafeTestEnvironmentError(`TEST_SUPABASE_URL is not a valid URL: ${supabaseUrl}`);
  }

  const appSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (appSupabaseUrl && appSupabaseUrl.trim() !== "" && sameOrigin(supabaseUrl, appSupabaseUrl)) {
    throw new UnsafeTestEnvironmentError(
      "TEST_SUPABASE_URL has the same origin as NEXT_PUBLIC_SUPABASE_URL — refusing to run " +
        "destructive integration tests against the app's own configured Supabase project.",
    );
  }

  return { supabaseUrl, serviceRoleKey, anonKey };
}
