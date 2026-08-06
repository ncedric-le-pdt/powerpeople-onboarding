import { test, expect } from "@playwright/test";

// Infrastructure smoke test (Ticket 5.12.1) — proves Playwright, the
// configured webServer, and baseURL all work end-to-end against a real
// running app. Deliberately never submits either form: no recovery
// email is sent, no applicant is created, no database write happens.
// Full E2E regression coverage (signup, recovery request, magic-link
// consumption) belongs to Ticket 5.12.5.
test.describe("/start page", () => {
  test("loads in new-applicant mode with exactly one active form", async ({ page }) => {
    await page.goto("/start");

    await expect(
      page.getByRole("heading", { level: 1, name: "Onboarding starten" }),
    ).toBeVisible();
    await expect(page.getByLabel("E-Mail-Adresse")).toBeVisible();
    await expect(page.getByLabel("Telefonnummer")).toBeVisible();

    await expect(page.locator('input[type="email"]')).toHaveCount(1);
  });

  test("switches to continue mode without navigation or reload", async ({ page }) => {
    await page.goto("/start");
    const initialUrl = page.url();

    await page
      .getByRole("button", { name: "Sie haben bereits begonnen? Vorgang fortsetzen" })
      .click();

    await expect(
      page.getByRole("heading", { level: 1, name: "Vorgang fortsetzen" }),
    ).toBeVisible();
    await expect(page.getByLabel("E-Mail-Adresse")).toBeVisible();
    await expect(page.getByLabel("Telefonnummer")).not.toBeVisible();
    await expect(page.locator('input[type="email"]')).toHaveCount(1);

    expect(page.url()).toBe(initialUrl);
  });
});
