import { defineConfig, devices } from "@playwright/test";
import { assertSafeTestEnvironment } from "./tests/helpers/environment";

const PORT = Number(process.env.PLAYWRIGHT_PORT ?? 3000);
const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? `http://127.0.0.1:${PORT}`;

// `npm run build && npm run start` is the default because it's what CI
// must run to be trustworthy: `next dev`'s on-demand compilation and
// HMR/fast-refresh behavior differ meaningfully from the production
// server, and a flaky first-request compile stall under `next dev` is a
// common source of false-negative E2E timeouts. Local iteration speed
// still matters, so `PLAYWRIGHT_DEV_SERVER=true` opts into `next dev`
// instead — use it while writing/debugging a spec, but CI (and anyone
// verifying a change before commit) should run the default.
const useDevServer = process.env.PLAYWRIGHT_DEV_SERVER === "true";

// ---------------------------------------------------------------------
// Safety boundary (Ticket 5.12.5): the actual Next.js server process
// Playwright's webServer spawns must NEVER read .env.local's own
// NEXT_PUBLIC_SUPABASE_URL — that file points at the linked *remote*
// Supabase project (the one this whole E2E suite exists to avoid
// touching), and E2E specs submit real forms that write real rows.
//
// assertSafeTestEnvironment() is the same fail-closed guard the RPC
// integration suite already uses (Ticket 5.12.3): it loads
// .env.test.local and throws unless TEST_SUPABASE_URL resolves to
// localhost/127.0.0.1. Config *evaluation* itself throws before any
// server or browser starts if that guard fails — there is no path by
// which this config can silently fall through to production
// credentials because they're simply never read here at all.
//
// The verified local values are then explicitly mapped onto the app's
// own env var names (a completely different namespace —
// NEXT_PUBLIC_SUPABASE_URL vs TEST_SUPABASE_URL) and passed via
// webServer.env below. NEXT_PUBLIC_* vars are inlined into the client
// bundle at *build* time, so the command also removes any stale `.next`
// build directory first — otherwise a previously-built bundle (compiled
// against .env.local's remote URL by an ordinary `npm run build`) could
// be served instead of a fresh, correctly-enved one.
const localTestConfig = assertSafeTestEnvironment();

// RESEND_API_KEY is deliberately never forwarded from the ambient shell
// environment — set to an empty string here so it always wins over any
// inherited value (Playwright merges webServer.env over process.env,
// not the reverse). lib/email/client.ts's getResendClient() treats an
// empty/missing key as a hard failure that
// lib/applicants/recovery-service.ts already swallows safely (recovery
// requests always report success regardless), so this guarantees the
// E2E suite can never send a real external email even if a real
// RESEND_API_KEY happens to be exported in the shell that launched it.
const webServerEnv: Record<string, string> = {
  NEXT_PUBLIC_SUPABASE_URL: localTestConfig.supabaseUrl,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: localTestConfig.anonKey,
  SUPABASE_SECRET_KEY: localTestConfig.serviceRoleKey,
  NEXT_PUBLIC_APP_URL: baseURL,
  RESEND_API_KEY: "",
  // Same guarantee for Zvoove: an empty key makes every Zvoove request fail
  // closed before any network call, so no E2E flow can ever reach the real
  // Zvoove API, even if a real key is exported in the launching shell or
  // present in an .env file next to the app.
  ZVOOVE_API_KEY: "",
  RECOVERY_EMAIL_FROM: "PowerPeople E2E <e2e@example.invalid>",
  // Belehrungen invitations: preview mode exercises the whole Office
  // workflow without any email, usable link or status change. Live sending
  // is additionally locked in source (lib/belehrungen/config.ts).
  BELEHRUNGEN_SEND_MODE: "preview",
};

export default defineConfig({
  testDir: "./tests/e2e",
  // Provisions the one shared test Office account (Ticket 5.13.1) that
  // tests/e2e/office-auth.spec.ts signs in with — see
  // tests/helpers/e2e/global-setup.ts. Idempotent, so safe to run
  // against a local DB that wasn't freshly reset.
  globalSetup: "./tests/helpers/e2e/global-setup.ts",
  // Runs once after every spec finishes — the automated form of
  // section 15's "verify zero synthetic leaks via direct SQL" step
  // (tests/helpers/e2e/global-teardown.ts), independent of each spec's
  // own per-test cleanup. Also deletes the shared test Office account
  // global-setup.ts provisions.
  globalTeardown: "./tests/helpers/e2e/global-teardown.ts",
  timeout: 60_000,
  expect: {
    timeout: 8_000,
  },
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  // The `html` reporter is added only in CI (Ticket 5.12.6), so the
  // .github/workflows/ci.yml e2e job has a real playwright-report/ to
  // upload as a failure artifact — `open: "never"` keeps it from
  // trying to launch a browser on a headless runner. Local runs keep
  // the plain `list` reporter unchanged; nothing about local
  // developer output changes.
  reporter: process.env.CI
    ? [["list"], ["html", { outputFolder: "playwright-report", open: "never" }]]
    : [["list"]],

  use: {
    baseURL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },

  // Chromium only for this foundational ticket (per Ticket 5.12.1
  // scope) — Firefox/WebKit are deliberately deferred, not installed,
  // and not configured as projects here. Add them in a later ticket
  // once cross-browser coverage is actually needed; until then they
  // would only add install time and CI runtime with no test relying on
  // them. Desktop + a mobile viewport both use the Chromium engine, so
  // this still covers basic responsive behavior without a second
  // browser binary.
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "mobile-chromium",
      use: { ...devices["Pixel 5"] },
    },
  ],

  webServer: {
    command: useDevServer
      ? "npm run dev"
      : "rm -rf .next && npm run build && npm run start",
    url: baseURL,
    // Reusing an already-running local server is only "safe" in the
    // sense Playwright means it (fast local iteration) if that server
    // was itself started with these same local-only env values — e.g.
    // via `npm run dev` after exporting them by hand. A stray `next
    // dev`/`next start` left running from ordinary app development
    // would still be pointed at .env.local's remote project and would
    // silently be reused here. This mirrors the same operator
    // responsibility the RPC integration suite already places on
    // .env.test.local being configured correctly — set
    // PLAYWRIGHT_FORCE_FRESH_SERVER=true to always spawn a fresh,
    // guaranteed-local-env server instead of reusing one.
    reuseExistingServer: !process.env.CI && process.env.PLAYWRIGHT_FORCE_FRESH_SERVER !== "true",
    timeout: 180_000,
    stdout: "pipe",
    stderr: "pipe",
    env: webServerEnv,
  },
});
