import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, saveValidPersonalData } from "../helpers/applicant-fixtures";

// TASK3-PR3: Archiv navigation, search, detail page and Wiederherstellen.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Office archive", () => {
  test.describe.configure({ mode: "serial" });

  test("an archived applicant is hidden from the active list, listed and searchable in Archiv, and can be restored", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }, testInfo) => {
    const marker = `e2earch${randomUUID().slice(0, 8)}`;
    const archived = await createSyntheticApplicant(serviceClient, { email: `${marker}-a@example.invalid` });
    tracker.track(archived.applicantId);
    await saveValidPersonalData(serviceClient, archived.applicantId, { firstName: `${marker}Anna`, lastName: "Archiviert" });
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() where id = $1", [archived.applicantId]);
    const kept = await createSyntheticApplicant(serviceClient, { email: `${marker}-k@example.invalid` });
    tracker.track(kept.applicantId);
    await saveValidPersonalData(serviceClient, kept.applicantId, { firstName: `${marker}Zoe`, lastName: "Aktiv" });
    await dbPool.query("select public.internal_archive_applicant($1, 'manual', null)", [archived.applicantId]);

    await loginOffice(page);
    await page.goto(`/office/applicants?search=${marker}`);
    await expect(page.getByRole("row", { name: new RegExp(`${marker}Zoe Aktiv`) })).toBeVisible();
    await expect(page.getByText(`${marker}Anna Archiviert`)).toHaveCount(0);

    const mobile = testInfo.project.name.includes("mobile");
    if (mobile) {
      await page.goto("/office/archive");
    } else {
      await page.getByRole("link", { name: "Archiv", exact: true }).click();
      await expect(page).toHaveURL(/\/office\/archive$/);
    }
    await expect(page.getByRole("heading", { name: "Archiv", exact: true })).toBeVisible();

    // find-in-table: the Archiv keeps its rows; the first hit is selected, marked and in view
    await page.getByTestId("find-input").fill(marker);
    await expect(page.getByTestId("find-counter")).toHaveText("1 / 1");
    const row = page.getByRole("row", { name: new RegExp(`${marker}Anna Archiviert`) });
    await expect(row).toBeVisible();
    await expect(row).toHaveAttribute("data-find-active", "true");
    await expect(page.getByText(`${marker}Zoe Aktiv`)).toHaveCount(0);
    await expect(row).toContainText("Nicht exportiert");
    await expect(row).toContainText("Mannheim");

    // compact date cell: explanation only on hover/focus; Aufbewahrung heading carries the 30-day rule once
    await expect(row.getByTestId("archive-date-details")).toBeHidden();
    await row.getByRole("button", { name: /Details zur Archivierung/ }).focus();
    await expect(row.getByTestId("archive-date-details")).toBeVisible();
    await expect(row.getByTestId("archive-date-details")).toContainText("Tage im Archiv");
    await page.getByRole("button", { name: "Hinweis zur Aufbewahrung" }).hover();
    await expect(page.getByRole("tooltip").filter({ hasText: "Archiviert – Aufbewahrungsprüfung nach 30 Tagen" })).toBeVisible();
    await expect(row.getByTestId("aufbewahrung-dates")).toContainText("Aktuelle Archivierung seit");
    await expect(row).not.toContainText("nach 30 Tagen");

    // The archived record opens in the detail page, which offers Wiederherstellen too.
    await page.goto(`/office/applicants/${archived.applicantId}?from=archive`);
    await expect(page.getByRole("status").filter({ hasText: "Archiviert seit" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Zurück zum Archiv" })).toBeVisible();

    if (mobile) {
      await page.getByRole("button", { name: "Wiederherstellen" }).click();
    } else {
      await page.goto(`/office/archive?search=${marker}`);
      await row.getByRole("button", { name: /wiederherstellen/ }).click();
    }
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("kein Export gestartet");
    await dialog.getByRole("button", { name: "Abbrechen" }).click();
    await expect(dialog).toBeHidden();

    if (mobile) {
      await page.getByRole("button", { name: "Wiederherstellen" }).click();
    } else {
      await row.getByRole("button", { name: /wiederherstellen/ }).click();
    }
    await page.getByRole("dialog").getByRole("button", { name: "Wiederherstellen" }).click();
    await expect(page.getByRole("dialog")).toBeHidden(); // closes only after the restore succeeded

    await page.goto(`/office/archive?search=${marker}`);
    await expect(page.getByText(`${marker}Anna Archiviert`)).toHaveCount(0);
    await page.goto(`/office/applicants?search=${marker}`);
    await expect(page.getByRole("row", { name: new RegExp(`${marker}Anna Archiviert`) })).toBeVisible();
  });
});
