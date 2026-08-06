import { test, expect } from "../helpers/e2e/fixtures";
import { generateSyntheticApplicantEmail } from "../helpers/test-data";
import { createSyntheticApplicant } from "../helpers/applicant-fixtures";

const RESUME_TOKEN_COOKIE_NAME = "pp_onboarding_v1";

// Ticket 5.12.5 section 5: the /start app entry flow, through the real
// browser, against the isolated local Supabase stack only.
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

  test("switches to continue mode and back without navigation or reload", async ({ page }) => {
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
    expect(page.url()).toBe(initialUrl);

    await page.getByRole("button", { name: "Noch nicht begonnen? Onboarding starten" }).click();
    await expect(
      page.getByRole("heading", { level: 1, name: "Onboarding starten" }),
    ).toBeVisible();
    await expect(page.getByLabel("Telefonnummer")).toBeVisible();
    expect(page.url()).toBe(initialUrl);
  });

  test("creates a new applicant with a valid email and phone, redirects to Welcome", async ({
    page,
    context,
    tracker,
    dbPool,
  }) => {
    const email = generateSyntheticApplicantEmail();
    await page.goto("/start");
    await page.getByLabel("E-Mail-Adresse").fill(email);
    await page.getByLabel("Telefonnummer").fill("+49 151 23456789");
    await page.getByRole("button", { name: "Weiter" }).click();

    await expect(
      page.getByRole("heading", { level: 1, name: "Willkommen bei PowerPeople" }),
    ).toBeVisible({ timeout: 15_000 });
    await expect(page).toHaveURL(/\/onboarding\/[0-9a-f-]{36}$/);

    // Track for cleanup — look up the id this real submission created.
    const { rows } = await dbPool.query("select id from public.applicants where email = $1", [
      email.toLowerCase(),
    ]);
    expect(rows).toHaveLength(1);
    tracker.track(rows[0].id);

    // Correct session cookie behavior: HttpOnly, present, non-empty.
    const cookies = await context.cookies();
    const sessionCookie = cookies.find((cookie) => cookie.name === RESUME_TOKEN_COOKIE_NAME);
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie!.httpOnly).toBe(true);
    expect(sessionCookie!.value.length).toBeGreaterThan(20);

    // No raw token, applicant id, or other backend detail visible in
    // the DOM or the URL — the URL only ever carries the public,
    // non-secret resumeTokenId (a UUID), never the applicantId or the
    // raw session-cookie token value.
    expect(page.url()).not.toContain(rows[0].id);
    expect(page.url()).not.toContain(sessionCookie!.value);
    await expect(page.locator("body")).not.toContainText(rows[0].id);
    await expect(page.locator("body")).not.toContainText(sessionCookie!.value);
  });

  test("empty email shows the required error and does not navigate away", async ({ page }) => {
    await page.goto("/start");
    await page.getByLabel("Telefonnummer").fill("+49 151 23456789");
    await page.getByRole("button", { name: "Weiter" }).click();

    await expect(page.getByText("E-Mail-Adresse ist erforderlich.")).toBeVisible();
    await expect(page).toHaveURL(/\/start$/);
  });

  test("malformed email shows the format error and does not navigate away", async ({ page }) => {
    await page.goto("/start");
    await page.getByLabel("E-Mail-Adresse").fill("not-an-email");
    await page.getByLabel("Telefonnummer").fill("+49 151 23456789");
    await page.getByRole("button", { name: "Weiter" }).click();

    await expect(page.getByText("Bitte geben Sie eine gültige E-Mail-Adresse ein.")).toBeVisible();
    await expect(page).toHaveURL(/\/start$/);
  });

  test("invalid phone shows the format error and does not navigate away", async ({ page }) => {
    await page.goto("/start");
    await page.getByLabel("E-Mail-Adresse").fill(generateSyntheticApplicantEmail());
    await page.getByLabel("Telefonnummer").fill("call me maybe");
    await page.getByRole("button", { name: "Weiter" }).click();

    await expect(page.getByText("Bitte geben Sie eine gültige Telefonnummer ein.")).toBeVisible();
    await expect(page).toHaveURL(/\/start$/);
  });

  test("submitting an already-registered email shows a visible error and does not navigate away", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const existing = await createSyntheticApplicant(serviceClient);
    tracker.track(existing.applicantId);

    await page.goto("/start");
    await page.getByLabel("E-Mail-Adresse").fill(existing.email);
    await page.getByLabel("Telefonnummer").fill("+49 151 99999999");
    await page.getByRole("button", { name: "Weiter" }).click();

    // Scoped to the app's own <p role="alert"> error element (every form
    // in this codebase uses this same pattern) — an unscoped
    // getByRole("alert") also intermittently matches Next.js's own
    // <div role="alert" id="__next-route-announcer__"> a11y live region,
    // causing a strict-mode violation.
    await expect(page.locator('p[role="alert"]')).toBeVisible();
    await expect(page).toHaveURL(/\/start$/);
  });
});
