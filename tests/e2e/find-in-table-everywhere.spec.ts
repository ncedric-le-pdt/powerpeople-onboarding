import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { resolveTestOfficeUserId } from "../helpers/office-fixtures";
import { createExportedApplicantForTest, deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../helpers/lohn-fixtures";

// Find-in-table on the Bewerber:innen list, Einladungen and the Lohn tables: one shared component, first match
// selected and highlighted, original sort / filters kept in the URL, the existing search left in place.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;
const LOHN_PASSWORD = "Lohn-E2E-Password-1!";
const lohnEmail = generateSyntheticLohnEmail();

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Find-in-table on Office and Lohn tables", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({ serviceClient }) => {
    await ensureTestLohnUser(serviceClient, { email: lohnEmail, password: LOHN_PASSWORD, fullName: "Lena Lohn" });
  });
  test.afterEach(async ({ dbPool, tracker }) => {
    const ids = tracker.getTrackedApplicantIds();
    if (ids.length === 0) return;
    await dbPool.query(
      `delete from public.applicant_zvoove_document_exports
        where applicant_document_id in (select id from public.applicant_documents where applicant_id = any($1::uuid[]))`,
      [ids],
    );
  });
  test.afterAll(async ({ serviceClient }) => {
    await deleteTestLohnUser(serviceClient, lohnEmail);
  });

  test("Bewerber:innen: find keeps the sorted list, selects and highlights the match; the existing search stays", async ({ page, serviceClient, tracker }) => {
    const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
    const applicant = await createExportedApplicantForTest(serviceClient, tracker, officeUserId);
    await loginOffice(page);
    await page.goto("/office/applicants?sort=name&dir=asc");
    // the pre-existing text filter is still there
    await expect(page.getByPlaceholder(/Name|Suche/i).first()).toBeVisible();

    await page.getByTestId("find-input").fill(applicant.firstName.toUpperCase());
    await expect(page.getByTestId("find-counter")).toContainText("/");
    const row = page.locator(`[data-record-id="${applicant.applicantId}"]`);
    await expect(page.getByTestId("find-listbox").getByRole("option").first()).toBeVisible();
    // select this applicant explicitly (other rows of the shared database may match too)
    await page.getByTestId("find-listbox").getByRole("option", { name: new RegExp(applicant.firstName) }).first().click();
    await expect(row).toHaveAttribute("data-find-active", "true");
    await expect(row.getByTestId("find-highlight").first()).toBeVisible();
    await expect(row).toBeInViewport();
    expect(page.url()).toContain("sort=name"); // sort kept; typing never navigates away

    await page.getByRole("button", { name: "Suche leeren" }).click();
    await expect(row).not.toHaveAttribute("data-find-active", "true");
  });

  test("Einladungen: the find box is present, reports no hit clearly and keeps the page usable", async ({ page }) => {
    await loginOffice(page);
    await page.goto("/office/invitations");
    await page.getByTestId("find-input").fill("zzzz-kein-treffer-zzzz");
    await expect(page.getByTestId("find-empty")).toBeVisible();
    await expect(page.getByRole("button", { name: "Nächster Treffer" })).toBeDisabled();
  });

  test("Lohn: Exportiert, Erledigt and the dashboard use the same find; the Lohn session is required", async ({ page, serviceClient, tracker }) => {
    const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
    const applicant = await createExportedApplicantForTest(serviceClient, tracker, officeUserId);

    // an Office session is no Lohn session: the endpoint refuses
    await loginOffice(page);
    const denied = await page.request.get("/api/lohn/find?source=lohn-exported&term=an");
    expect(denied.status()).toBe(401);
    await page.context().clearCookies();

    await page.goto("/lohn/login");
    await page.getByLabel("E-Mail-Adresse").fill(lohnEmail);
    await page.getByLabel("Passwort").fill(LOHN_PASSWORD);
    await page.getByRole("button", { name: "Anmelden" }).click();
    await expect(page).toHaveURL(/\/lohn$/, { timeout: 15_000 });

    for (const path of ["/lohn/exported", "/lohn"]) {
      await page.goto(path);
      await page.getByTestId("find-input").fill(applicant.firstName);
      await expect(page.getByTestId("find-counter")).toContainText("/");
      const row = page.locator(`[data-record-id="${applicant.applicantId}"]`);
      if (path === "/lohn/exported") {
        await page.getByTestId("find-listbox").getByRole("option", { name: new RegExp(applicant.firstName) }).first().click();
        await expect(row).toHaveAttribute("data-find-active", "true");
      }
    }
    await page.goto("/lohn/exported");
    await page.getByTestId("find-input").fill("zzzz-kein-treffer-zzzz");
    await expect(page.getByTestId("find-empty")).toBeVisible();
  });
});

test.describe("Find box layout", () => {
  test("the find box never makes a list page scroll sideways on a phone", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    await loginOffice(page);
    for (const path of ["/office/applicants", "/office/updates", "/office/invitations", "/office/archive"]) {
      await page.goto(path);
      await expect(page.getByTestId("find-input")).toBeVisible();
      const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
      expect(fits, path).toBe(true);
    }
  });
});
