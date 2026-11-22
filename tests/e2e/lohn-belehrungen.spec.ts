import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { cleanupDashboardData, seedDashboardApplicant } from "../helpers/belehrungen-dashboard-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../helpers/lohn-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../helpers/office-fixtures";

// Package 2, Lohn side: the dedicated read-only /lohn/belehrungen section, branch isolation and the role split.

const PASSWORD = "Lohn-E2E-Password-1!";
const MANNHEIM_OFFICE = 100;
const lohnEmail = generateSyntheticLohnEmail();
const otherBranchEmail = generateSyntheticLohnEmail();
// A dedicated Office account: Lohn tests must never end sessions of the shared one.
const officeOnlyEmail = generateSyntheticOfficeEmail();

async function loginLohn(page: Page, email: string): Promise<void> {
  await page.goto("/lohn/login");
  await page.getByLabel("E-Mail-Adresse").fill(email);
  await page.getByLabel("Passwort").fill(PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/lohn$/, { timeout: 15_000 });
}

test.describe("Lohn Belehrungen", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({ serviceClient }) => {
    await ensureTestLohnUser(serviceClient, { email: lohnEmail, password: PASSWORD, fullName: "Lena Lohn", branch: "Mannheim" });
    await ensureTestLohnUser(serviceClient, { email: otherBranchEmail, password: PASSWORD, fullName: "Hanna Hannover", branch: "Hannover" });
  });

  test.afterEach(async ({ dbPool, tracker }) => {
    await cleanupDashboardData(dbPool, tracker.getTrackedApplicantIds());
  });

  test.afterAll(async ({ serviceClient }) => {
    await deleteTestLohnUser(serviceClient, lohnEmail);
    await deleteTestLohnUser(serviceClient, otherBranchEmail);
    await deleteTestOfficeUser(serviceClient, officeOnlyEmail);
  });

  test("unauthenticated visits go to the Lohn login", async ({ page }) => {
    await page.goto("/lohn/belehrungen");
    await expect(page).toHaveURL(/\/lohn\/login$/);
  });

  test("shows all six sections read-only, with the seeded rows of the user's branch", async ({ page, serviceClient, dbPool, tracker }) => {
    const open = await seedDashboardApplicant(serviceClient, dbPool, tracker, { branch: "Mannheim", zvooveOfficeId: MANNHEIM_OFFICE, state: "exportiert" });
    const accepted = await seedDashboardApplicant(serviceClient, dbPool, tracker, { branch: "Mannheim", zvooveOfficeId: MANNHEIM_OFFICE, state: "accepted" });
    const waiting = await seedDashboardApplicant(serviceClient, dbPool, tracker, { branch: "Mannheim", zvooveOfficeId: MANNHEIM_OFFICE, state: "waiting" });
    const recon = await seedDashboardApplicant(serviceClient, dbPool, tracker, { branch: "Mannheim", zvooveOfficeId: MANNHEIM_OFFICE, state: "reconciliation" });
    await loginLohn(page, lohnEmail);

    // Navigation entry in the sidebar.
    const menuButton = page.getByRole("button", { name: /Menü öffnen/ });
    if (await menuButton.isVisible()) await menuButton.click();
    await page.getByRole("link", { name: "Belehrungen", exact: true }).click();
    await expect(page).toHaveURL(/\/lohn\/belehrungen$/);
    await expect(page.getByRole("heading", { name: "Belehrungen", level: 1 })).toBeVisible();
    for (const label of ["Geschickt", "Offen", "Abgegeben"]) {
      await expect(page.getByRole("link", { name: new RegExp(`^\\d+\\s*${label}$`) })).toBeVisible();
    }
    // Lohn has no Exportiert card and no exported-employee directory.
    await expect(page.getByRole("link", { name: /^\d+\s*Exportiert$/ })).toHaveCount(0);
    const nav = page.getByRole("navigation", { name: "Überwachung" });
    for (const label of ["Einladungen", "Wartet auf Mitarbeiter Status", "Übertragungsfehler"]) {
      await expect(nav.getByRole("link", { name: new RegExp(label) })).toBeVisible();
    }

    // Default view is Geschickt: the applicant still awaiting an invitation (exported only) is not listed.
    await expect(page.getByText(accepted.personalnummer)).toBeVisible();
    await expect(page.getByText(open.personalnummer)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Belehrung senden" })).toHaveCount(0);
    await expect(page.getByRole("checkbox")).toHaveCount(0);
    // The name links to the read-only Lohn detail page of exactly that employee, which opens (no 404).
    await expect(page.locator(`main a[href="/lohn/belehrungen/${accepted.applicantId}"]`)).toBeVisible();
    await page.goto(`/lohn/belehrungen/${accepted.applicantId}`);
    await expect(page.getByTestId("employee-fields")).toContainText(accepted.personalnummer);
    await page.goBack();

    // ?view=exportiert is not a Lohn view: it falls back to Geschickt.
    await page.goto("/lohn/belehrungen?view=exportiert");
    await expect(page.getByText(open.personalnummer)).toHaveCount(0);

    await page.goto("/lohn/belehrungen?view=einladungen");
    await expect(page.getByTestId("monitor-row").filter({ hasText: accepted.personalnummer })).toContainText("Vom E-Mail-Anbieter angenommen");

    await page.goto("/lohn/belehrungen?view=wartet_auf_mitarbeiter");
    await expect(page.getByTestId("monitor-row").filter({ hasText: waiting.personalnummer })).toContainText("noch als Bewerber geführt");

    await page.goto("/lohn/belehrungen?view=osh_fehler");
    // The applicant's other (pending) record is blocked by the missing mapping: pick the reconciliation row.
    const reconRow = page.locator('tr[data-reason="reconciliation_required"]').filter({ hasText: recon.personalnummer });
    await expect(reconRow).toContainText("Manuelle Prüfung in zvoove erforderlich");
    // Read-only: no controls, no links into Office.
    await expect(page.getByRole("main").getByRole("button", { name: /senden|erneut|speichern|export/i })).toHaveCount(0);
    expect(await page.locator('main a[href^="/office"]').count()).toBe(0);
  });

  test("branch isolation: a Hannover Lohn user sees none of the Mannheim rows", async ({ page, serviceClient, dbPool, tracker }) => {
    const mannheim = await seedDashboardApplicant(serviceClient, dbPool, tracker, { branch: "Mannheim", zvooveOfficeId: MANNHEIM_OFFICE, state: "reconciliation" });
    const mannheimOpen = await seedDashboardApplicant(serviceClient, dbPool, tracker, { branch: "Mannheim", zvooveOfficeId: MANNHEIM_OFFICE, state: "exportiert" });
    await loginLohn(page, otherBranchEmail);

    for (const view of ["geschickt", "einladungen", "wartet_auf_mitarbeiter", "osh_fehler"]) {
      await page.goto(`/lohn/belehrungen?view=${view}`);
      await expect(page.getByRole("heading", { name: "Belehrungen", level: 1 })).toBeVisible();
      await expect(page.getByText(mannheim.personalnummer)).toHaveCount(0);
      await expect(page.getByText(mannheimOpen.personalnummer)).toHaveCount(0);
    }
  });

  test("an Office-only account cannot open the Lohn section", async ({ page, serviceClient }) => {
    await ensureTestOfficeUser(serviceClient, { email: officeOnlyEmail, password: PASSWORD });
    await page.goto("/office/login");
    await page.getByLabel("E-Mail-Adresse").fill(officeOnlyEmail);
    await page.getByLabel("Passwort").fill(PASSWORD);
    await page.getByRole("button", { name: "Anmelden" }).click();
    await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
    await page.goto("/lohn/belehrungen");
    await expect(page).toHaveURL(/\/lohn\/login$/);
  });

  test("a Lohn account cannot use the Office Belehrungen dashboard", async ({ page }) => {
    await loginLohn(page, lohnEmail);
    await page.goto("/office/belehrungen?view=osh_fehler");
    await expect(page).toHaveURL(/\/office\/login$/);
  });
});
