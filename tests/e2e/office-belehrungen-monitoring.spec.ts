import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { cleanupDashboardData, seedDashboardApplicant } from "../helpers/belehrungen-dashboard-fixtures";

// Package 2, Office side: Exportiert = awaiting the first accepted invitation, plus the three read-only
// monitoring tabs. State is seeded in the database (the E2E app runs in preview send mode, where no invitation
// can really be accepted); every assertion locates its own rows by their unique Personalnummer.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;
// Zvoove office 100 is mapped to Mannheim (the Office test account's branch).
const MANNHEIM_OFFICE = 100;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Office Belehrungen dashboard & monitoring", () => {
  // Shared Office test account — serial, like every other Office spec.
  test.describe.configure({ mode: "serial" });

  test.afterEach(async ({ dbPool, tracker }) => {
    await cleanupDashboardData(dbPool, tracker.getTrackedApplicantIds());
  });

  test("an accepted invitation leaves Exportiert but stays in Geschickt and Einladungen; a failed one stays actionable", async ({
    page, serviceClient, dbPool, tracker,
  }) => {
    const waiting = await seedDashboardApplicant(serviceClient, dbPool, tracker, { branch: "Mannheim", zvooveOfficeId: MANNHEIM_OFFICE, state: "exportiert" });
    const accepted = await seedDashboardApplicant(serviceClient, dbPool, tracker, { branch: "Mannheim", zvooveOfficeId: MANNHEIM_OFFICE, state: "accepted" });
    const failed = await seedDashboardApplicant(serviceClient, dbPool, tracker, { branch: "Mannheim", zvooveOfficeId: MANNHEIM_OFFICE, state: "failed" });
    await loginOffice(page);

    // The overview no longer has an Exportiert table: the not yet invited applicants are not listed there.
    await page.goto("/office/belehrungen");
    await expect(page.getByText(waiting.personalnummer)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Belehrung senden" })).toHaveCount(0);
    // the overview opens on Geschickt, where the accepted invitation is listed
    await expect(page.getByText(accepted.personalnummer)).toBeVisible();

    await page.goto("/office/belehrungen?view=geschickt");
    await expect(page.getByText(accepted.personalnummer)).toBeVisible();

    await page.goto("/office/belehrungen?view=einladungen");
    const rows = page.getByTestId("monitor-row");
    const acceptedRow = rows.filter({ hasText: accepted.personalnummer });
    await expect(acceptedRow).toContainText("Manuell");
    await expect(acceptedRow.getByTestId("provider-status")).toContainText("Vom E-Mail-Anbieter angenommen (Zustellung nicht bestätigt)");
    await expect(acceptedRow).not.toContainText(/^Zugestellt/);
    const failedRow = rows.filter({ hasText: failed.personalnummer });
    await expect(failedRow).toContainText("Versand fehlgeschlagen");
    await expect(failedRow).toContainText("Systemkonfiguration unvollständig (E-Mail-Dienst)");
    await expect(rows.filter({ hasText: waiting.personalnummer })).toHaveCount(0);
  });

  test("Wartet auf Mitarbeiter and OSH-Fehler list the seeded applicants with actionable, read-only explanations", async ({
    page, serviceClient, dbPool, tracker,
  }) => {
    const waiting = await seedDashboardApplicant(serviceClient, dbPool, tracker, { branch: "Mannheim", zvooveOfficeId: MANNHEIM_OFFICE, state: "waiting" });
    const recon = await seedDashboardApplicant(serviceClient, dbPool, tracker, { branch: "Mannheim", zvooveOfficeId: MANNHEIM_OFFICE, state: "reconciliation" });
    await loginOffice(page);

    await page.goto("/office/belehrungen?view=wartet_auf_mitarbeiter");
    const waitingRow = page.getByTestId("monitor-row").filter({ hasText: waiting.personalnummer });
    await expect(waitingRow).toContainText("Sicherheitsbelehrung");
    await expect(waitingRow).toContainText("Folgebelehrung Infektionsschutz");
    await expect(waitingRow).toContainText("Ausstehend");
    await expect(waitingRow).toContainText("noch als Bewerber geführt");

    await page.goto("/office/belehrungen?view=osh_fehler");
    // The applicant's other (pending) record is blocked by the missing mapping: pick the reconciliation row.
    const reconRow = page.locator('tr[data-reason="reconciliation_required"]').filter({ hasText: recon.personalnummer });
    await expect(reconRow).toContainText("Manuelle Prüfung in zvoove erforderlich");
    await expect(reconRow).toContainText("mehrere identische Einträge");
    // No retry / write controls anywhere in the section.
    const section = page.getByRole("region", { name: "Übertragungsfehler" });
    await expect(section.getByRole("button", { name: /erneut|Retry|Senden|Speichern/i })).toHaveCount(0);
    await expect(section.getByRole("checkbox")).toHaveCount(0);
  });

  test("the three tabs are reachable from the dashboard with counts, and unknown views fall back safely", async ({ page }) => {
    await loginOffice(page);
    await page.goto("/office/belehrungen");
    const nav = page.getByRole("navigation", { name: "Überwachung" });
    for (const label of ["Einladungen", "Wartet auf Mitarbeiter Status", "Übertragungsfehler"]) {
      await expect(nav.getByRole("link", { name: new RegExp(`^${label}\\s*\\d+$`) })).toBeVisible();
    }
    await nav.getByRole("link", { name: /Übertragungsfehler/ }).click();
    await expect(page).toHaveURL(/view=osh_fehler/);
    await expect(page.getByRole("link", { name: /Übertragungsfehler/ })).toHaveAttribute("aria-current", "page");

    await page.goto("/office/belehrungen?view=evil&page=-1");
    await expect(page.getByRole("heading", { name: "Geschickt", level: 2 })).toBeVisible();
  });

  test("the monitoring tabs need an Office login", async ({ page }) => {
    for (const view of ["einladungen", "wartet_auf_mitarbeiter", "osh_fehler"]) {
      await page.goto(`/office/belehrungen?view=${view}`);
      await expect(page).toHaveURL(/\/office\/login$/);
    }
  });
});
