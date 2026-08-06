import { defineConfig, devices } from "@playwright/test";

const PORT = 3000;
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

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 30_000,
  expect: {
    timeout: 5_000,
  },
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: [["list"]],

  use: {
    baseURL,
    trace: "retain-on-failure",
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
    command: useDevServer ? "npm run dev" : "npm run build && npm run start",
    url: baseURL,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
  },
});
