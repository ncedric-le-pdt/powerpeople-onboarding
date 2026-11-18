import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, saveValidPersonalData } from "../helpers/applicant-fixtures";

// TASK3-PR1: post-submission "Nicht angetreten". Manuell erledigt needs a
// zvoove-imported applicant and is covered at database and component level.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Office operational outcomes", () => {
  test.describe.configure({ mode: "serial" });

  test("a submitted applicant can be marked Nicht angetreten from the list: confirmation, then it moves from Aktiv to Verlauf", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }, testInfo) => {
    const marker = `e2eout${randomUUID().slice(0, 8)}`;
    const submitted = await createSyntheticApplicant(serviceClient, { email: `${marker}-sub@example.invalid` });
    tracker.track(submitted.applicantId);
    await saveValidPersonalData(serviceClient, submitted.applicantId, { firstName: `${marker}Anna`, lastName: "Eingereicht" });
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() where id = $1", [submitted.applicantId]);

    const unsubmitted = await createSyntheticApplicant(serviceClient, { email: `${marker}-open@example.invalid` });
    tracker.track(unsubmitted.applicantId);
    await saveValidPersonalData(serviceClient, unsubmitted.applicantId, { firstName: `${marker}Zoe`, lastName: "Offen" });

    await loginOffice(page);
    await page.goto(`/office/applicants?search=${marker}`);

    const submittedRow = page.getByRole("row", { name: new RegExp(`${marker}Anna Eingereicht`) });
    const openRow = page.getByRole("row", { name: new RegExp(`${marker}Zoe Offen`) });
    await expect(submittedRow).toBeVisible();
    await expect(openRow).toBeVisible();
    // Not eligible: not submitted, and not zvoove-imported.
    await expect(openRow.getByRole("button", { name: /Nicht angetreten|Manuell erledigt/ })).toHaveCount(0);
    await expect(submittedRow.getByRole("button", { name: /Manuell erledigt/ })).toHaveCount(0);

    // On the narrow mobile layout the list's action column sits off-screen
    // inside the horizontally scrolled table, so the same action is driven
    // from the detail page there; the row action is exercised on desktop.
    const mobile = testInfo.project.name.includes("mobile");
    const actionScope = mobile ? page : submittedRow;
    if (mobile) {
      await page.goto(`/office/applicants/${submitted.applicantId}`);
    }
    await actionScope.getByRole("button", { name: /Nicht angetreten/ }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Nicht angetreten");
    // Cancel changes nothing.
    await dialog.getByRole("button", { name: "Abbrechen" }).click();
    await expect(dialog).toBeHidden();

    await actionScope.getByRole("button", { name: /Nicht angetreten/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Bestätigen" }).click();

    if (mobile) {
      await expect(page.getByRole("status").filter({ hasText: "Nicht angetreten" })).toBeVisible();
      await page.goto(`/office/applicants?search=${marker}`);
    }
    await expect(page.getByRole("row", { name: new RegExp(`${marker}Anna Eingereicht`) })).toHaveCount(0);
    await expect(openRow).toBeVisible();

    await page.goto(`/office/applicants?search=${marker}&ansicht=verlauf`);
    await expect(page.getByRole("link", { name: "Zu aktiven Bewerber:innen" })).toBeVisible();
    const historyRow = page.getByRole("row", { name: new RegExp(`${marker}Anna Eingereicht`) });
    await expect(historyRow).toBeVisible();
    await expect(historyRow).toContainText("Nicht angetreten");
    await expect(page.getByRole("row", { name: new RegExp(`${marker}Zoe Offen`) })).toHaveCount(0);

    // The detail page stays reachable and shows the outcome, with no further action.
    await page.goto(`/office/applicants/${submitted.applicantId}`);
    await expect(page.getByRole("status").filter({ hasText: "Nicht angetreten" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Nicht angetreten" })).toHaveCount(0);
  });
});
