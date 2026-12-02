import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";

// Belehrungen module foundation (B1): auth gate, sidebar entry, the
// four database-backed cards and the empty Geschickt / Noch offen /
// Abgegeben views. Exportiert is deliberately not asserted on content —
// other specs in the suite export applicants, so its size is not fixed.
// No spec creates Belehrungen cycles yet (the workflow ships later), so
// the three workflow views are genuinely empty.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Office Belehrungen", () => {
  // Shared Office test account — serial, like every other Office spec.
  test.describe.configure({ mode: "serial" });

  test("unauthenticated visits to the Belehrungen routes redirect to /office/login", async ({ page }) => {
    await page.goto("/office/belehrungen");
    await expect(page).toHaveURL(/\/office\/login$/);

    await page.goto(`/office/belehrungen/${randomUUID()}`);
    await expect(page).toHaveURL(/\/office\/login$/);
  });

  test("the sidebar BELEHRUNGEN section links to the four-card dashboard", async ({ page }) => {
    await loginOffice(page);

    const menuButton = page.getByRole("button", { name: "Menü öffnen" });
    if (await menuButton.isVisible()) {
      await menuButton.click();
    }
    await expect(page.getByText("BELEHRUNGEN", { exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Belehrungen", exact: true }).click();

    await expect(page).toHaveURL(/\/office\/belehrungen$/);
    await expect(page.getByRole("heading", { name: "Belehrungen", level: 1 })).toBeVisible();
    for (const label of ["Geschickt", "Offen", "Abgegeben"]) {
      await expect(page.getByRole("link", { name: new RegExp(`^\\d+\\s*${label}$`) })).toBeVisible();
    }
    // the Exportiert box and table are gone from the overview (export data stays in the applicant details)
    await expect(page.getByRole("link", { name: /^\d+\s*Exportiert$/ })).toHaveCount(0);
  });

  test("Geschickt, Noch offen and Abgegeben show their empty states and a zero count", async ({ page }) => {
    await loginOffice(page);

    const views: [string, string, string][] = [
      ["geschickt", "Geschickt", "Noch keine Belehrung verschickt"],
      ["noch_offen", "Offen", "Keine offenen Belehrungen"],
      ["abgegeben", "Abgegeben", "Noch keine Belehrung abgegeben"],
    ];
    for (const [view, label, emptyTitle] of views) {
      await page.goto(`/office/belehrungen?view=${view}`);
      await expect(page.getByRole("heading", { name: emptyTitle })).toBeVisible();
      await expect(page.getByRole("link", { name: new RegExp(`^0\\s*${label}$`) })).toBeVisible();
    }
  });

  test("an unknown Belehrungen employee id is a 404 page, not an error", async ({ page }) => {
    await loginOffice(page);

    await page.goto(`/office/belehrungen/${randomUUID()}`);
    await expect(page.getByRole("heading", { name: "Mitarbeiter nicht gefunden" })).toBeVisible();

    await page.goto("/office/belehrungen/not-a-uuid");
    await expect(page.getByRole("heading", { name: "Mitarbeiter nicht gefunden" })).toBeVisible();
  });
});
