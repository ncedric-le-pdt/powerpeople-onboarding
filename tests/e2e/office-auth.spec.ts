import { test, expect } from "../helpers/e2e/fixtures";

// Ticket 5.13.1: Office dashboard shell — auth gate, protected routing,
// session handling, logout, responsive sidebar. The shared test Office
// account (TEST_OFFICE_EMAIL/TEST_OFFICE_PASSWORD) is provisioned once
// for the whole suite by tests/helpers/e2e/global-setup.ts and deleted
// by global-teardown.ts — no spec here creates or deletes it itself.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function login(page: import("@playwright/test").Page) {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  // Same 15s allowance already used throughout this suite for
  // assertions that follow a real network round trip (see
  // documents.spec.ts and others) — signInWithPassword plus the
  // office_users authorization check is more than a simple client
  // render, and can be slow under heavy local parallel load.
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Office auth gate", () => {
  // Every test below signs in with the one shared TEST_OFFICE_EMAIL/
  // PASSWORD account (see the file header comment) rather than a
  // per-test-unique row the way every applicant fixture in this suite
  // works — deliberately, to keep Office account provisioning to a
  // single global setup/teardown pair. That means these tests are not
  // independent the way Playwright's default `fullyParallel` execution
  // assumes: concurrent sign-ins/sign-outs against the same account rack
  // up real contention (observed directly: real, non-flaky failures
  // under full-suite parallel load, not resource-contention flakiness).
  // Serial execution is the correct fix for a shared external resource,
  // not a workaround for a flaky test.
  test.describe.configure({ mode: "serial" });

  test("an unauthenticated visit to /office redirects to /office/login", async ({ page }) => {
    await page.goto("/office");
    await expect(page).toHaveURL(/\/office\/login$/);
    await expect(page.getByRole("heading", { name: "Office Anmeldung" })).toBeVisible();
  });

  test("valid credentials sign in and land on the dashboard shell", async ({ page }) => {
    await login(page);

    // Not getByText — Next.js's own route announcer
    // (#__next-route-announcer__) mirrors the new page's heading text
    // into an aria-live region after navigation, making a plain text
    // locator ambiguous (confirmed: this is what actually broke this
    // assertion under full-suite load, not a timing flake).
    //
    // "Office Dashboard" (Ticket 5.13.5) replaces the placeholder
    // heading this test originally asserted — full dashboard-content
    // coverage (KPI cards, attention/recent/export-ready sections)
    // lives in tests/e2e/office-dashboard.spec.ts; this test only
    // covers the auth-gate/shell concern it's actually named for.
    await expect(page.getByRole("heading", { name: "Office Dashboard" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Dashboard" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Abmelden" })).toBeVisible();
  });

  test("invalid credentials show a generic denial and stay on the login page", async ({ page }) => {
    await page.goto("/office/login");
    await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
    await page.getByLabel("Passwort").fill("definitely-the-wrong-password");
    await page.getByRole("button", { name: "Anmelden" }).click();

    // Scoped to the actual error paragraph, not getByRole("alert") or
    // getByText — Next.js's own route announcer
    // (#__next-route-announcer__) also has role="alert" and can mirror
    // page text, making both locators ambiguous. Same pattern already
    // used in onboarding-eu.spec.ts / submission-readonly.spec.ts.
    await expect(page.locator('p[role="alert"]')).toHaveText(
      "E-Mail-Adresse oder Passwort ist falsch.",
    );
    await expect(page).toHaveURL(/\/office\/login$/);
  });

  test("an already-authorized visit to /office/login redirects to /office", async ({ page }) => {
    await login(page);

    await page.goto("/office/login");
    await expect(page).toHaveURL(/\/office$/);
  });

  test("the Dashboard nav item is marked active while on /office", async ({ page }) => {
    await login(page);

    const dashboardLink = page.getByRole("link", { name: "Dashboard" });
    await expect(dashboardLink).toHaveAttribute("aria-current", "page");
  });

  test("logout returns to the login page and re-blocks /office", async ({ page }) => {
    await login(page);

    await page.getByRole("button", { name: "Abmelden" }).click();
    await expect(page).toHaveURL(/\/office\/login$/);

    await page.goto("/office");
    await expect(page).toHaveURL(/\/office\/login$/);
  });

  test.describe("mobile viewport (375px)", () => {
    test.use({ viewport: { width: 375, height: 812 } });

    test("sidebar is a drawer, opened via the header menu button and closed via its own close button", async ({
      page,
    }) => {
      await login(page);

      const dashboardLink = page.getByRole("link", { name: "Dashboard" });
      // Off-canvas, not merely hidden — collapsed via a translate
      // transform, so the link is present but not visible.
      await expect(dashboardLink).not.toBeInViewport();

      await page.getByRole("button", { name: "Menü öffnen" }).click();
      await expect(dashboardLink).toBeInViewport();

      await page.getByRole("button", { name: "Menü schließen" }).click();
      await expect(dashboardLink).not.toBeInViewport();
    });
  });
});
