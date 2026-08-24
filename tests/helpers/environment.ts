// Fail-closed safety guard for database/RPC integration tests.
//
// Deliberately does NOT fall back to NODE_ENV === "test" (NODE_ENV is
// set by too many tools, for too many unrelated reasons, to ever be
// trusted as a "yes, it is safe to run destructive database
// mutations" signal on its own).

// Loads .env.test.local into process.env using Node's built-in loader
// (no dotenv dependency needed — process.loadEnvFile is stable since
// Node 20.12/21.7, and this project runs on Node 24). This is a
// module-scope side effect, but a deliberately narrow one: this module
// is imported only by integration test files (tests/integration/**) —
// no unit or component test ever imports tests/helpers/environment.ts —
// so unit/component runs never load this file at all. Wrapped in
// try/catch because .env.test.local is gitignored and legitimately
// absent (CI without a local stack, or a machine that hasn't run
// `supabase start` yet); a missing file must not crash the whole test
// process, only leave TEST_ENVIRONMENT unset, which the guard below
// already turns into a clear, actionable error.
try {
  process.loadEnvFile(".env.test.local");
} catch {
  // Absent file is expected and fine — the checks below report the
  // specific missing variable(s) instead.
}

export type TestEnvironmentConfig = {
  supabaseUrl: string;
  serviceRoleKey: string;
  anonKey: string;
  databaseUrl: string | undefined;
};

export class UnsafeTestEnvironmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeTestEnvironmentError";
  }
}

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1"]);

function isLocalUrl(url: string): boolean {
  try {
    return LOCAL_HOSTNAMES.has(new URL(url).hostname);
  } catch {
    return false;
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
 * Four independent checks, all required:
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
 *   3. TEST_SUPABASE_URL must resolve to localhost or 127.0.0.1
 *      (Ticket 5.12.3) — the strongest form of this guard: every
 *      hosted Supabase URL (including the project linked via
 *      `supabase link`, and any future disposable cloud test project)
 *      is unconditionally rejected, not merely checked for equality
 *      with the app's own URL. There is deliberately no override flag
 *      to accept a hosted URL — if a disposable cloud test project is
 *      ever wanted instead of local Docker, that requires a deliberate
 *      code change to this guard, reviewed on its own, not an
 *      environment-variable escape hatch.
 *   4. TEST_SUPABASE_URL must not be the same origin as
 *      NEXT_PUBLIC_SUPABASE_URL or SUPABASE_INTERNAL_URL, when either
 *      happens to be present in the environment — redundant with check
 *      3 today (the app's URL is always hosted), but kept as defense-
 *      in-depth for any future local full-stack dev workflow where both
 *      could coincidentally be local. SUPABASE_INTERNAL_URL is what
 *      server-side code actually reaches Supabase through when it's
 *      set (see lib/supabase/urls.ts) — self-hosted production sets it
 *      to a different origin than NEXT_PUBLIC_SUPABASE_URL, so both
 *      must be checked.
 *   5. TEST_DATABASE_URL, if set, must also resolve to localhost/
 *      127.0.0.1 — same reasoning as check 3, applied to the direct
 *      Postgres connection string used only for cleanup (see
 *      tests/helpers/database.ts's createTestDatabasePool). Left
 *      optional at the type level (not every integration test needs
 *      direct DB access), but never accepted as a hosted value when it
 *      is present.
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
  const databaseUrl = process.env.TEST_DATABASE_URL;

  if (!supabaseUrl || !serviceRoleKey || !anonKey) {
    throw new UnsafeTestEnvironmentError(
      "TEST_SUPABASE_URL, TEST_SUPABASE_SERVICE_ROLE_KEY, and TEST_SUPABASE_ANON_KEY must all be set " +
        "to run database/RPC integration tests. Run `supabase start` and populate .env.test.local " +
        "from `supabase status` — see .env.example for the full contract.",
    );
  }

  if (!isLocalUrl(supabaseUrl)) {
    throw new UnsafeTestEnvironmentError(
      `TEST_SUPABASE_URL (${supabaseUrl}) is not a local Supabase stack — only localhost/127.0.0.1 ` +
        "URLs are accepted. Refusing to run destructive integration tests against any hosted " +
        "Supabase project, including the one linked via `supabase link`.",
    );
  }

  if (databaseUrl && !isLocalUrl(databaseUrl)) {
    throw new UnsafeTestEnvironmentError(
      "TEST_DATABASE_URL is set but is not a local Postgres connection — only localhost/127.0.0.1 " +
        "URLs are accepted for the direct cleanup connection.",
    );
  }

  const appSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (appSupabaseUrl && appSupabaseUrl.trim() !== "" && sameOrigin(supabaseUrl, appSupabaseUrl)) {
    throw new UnsafeTestEnvironmentError(
      "TEST_SUPABASE_URL has the same origin as NEXT_PUBLIC_SUPABASE_URL — refusing to run " +
        "destructive integration tests against the app's own configured Supabase project.",
    );
  }

  // Same check against SUPABASE_INTERNAL_URL: server-side code (see
  // lib/supabase/urls.ts's getSupabaseInternalUrl) reaches Supabase
  // through this variable when it's set, not NEXT_PUBLIC_SUPABASE_URL —
  // self-hosted production sets both to different origins, so the check
  // above alone no longer covers what the app's server actually talks to.
  const appInternalUrl = process.env.SUPABASE_INTERNAL_URL;
  if (appInternalUrl && appInternalUrl.trim() !== "" && sameOrigin(supabaseUrl, appInternalUrl)) {
    throw new UnsafeTestEnvironmentError(
      "TEST_SUPABASE_URL has the same origin as SUPABASE_INTERNAL_URL — refusing to run " +
        "destructive integration tests against the app's own configured Supabase project.",
    );
  }

  return { supabaseUrl, serviceRoleKey, anonKey, databaseUrl };
}
