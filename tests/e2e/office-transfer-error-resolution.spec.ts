import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { cleanupDashboardData, seedDashboardApplicant } from "../helpers/belehrungen-dashboard-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../helpers/office-fixtures";
import { ensureTestAdminUser } from "../helpers/admin-fixtures";
import { createTestDatabasePool, createTestServiceRoleClient } from "../helpers/database";

// "Erledigt" on an Übertragungsfehler: Administrator only (shown, dialog with mandatory reason, row and counter
// leave the list, the original error stays in the audit), never for an ordinary Office account. State is seeded in
// the database; zvoove office 100 is Mannheim.

const PASSWORD = "Transfer-E2E-Password-1!";
const MANNHEIM_OFFICE = 100;
const adminEmail = generateSyntheticOfficeEmail();
const officeEmail = generateSyntheticOfficeEmail();

async function signIn(page: Page, email: string): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(email);
  await page.getByLabel("Passwort").fill(PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
}

test.describe("Übertragungsfehler: Erledigt", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async () => {
    const client = createTestServiceRoleClient();
    const pool = createTestDatabasePool();
    try {
      await ensureTestAdminUser(client, pool, { email: adminEmail, password: PASSWORD });
      await ensureTestOfficeUser(client, { email: officeEmail, password: PASSWORD, branch: "Mannheim" });
    } finally {
      await pool.end();
    }
  });

  test.afterAll(async () => {
    const client = createTestServiceRoleClient();
    for (const email of [adminEmail, officeEmail]) await deleteTestOfficeUser(client, email);
  });

  test.afterEach(async ({ dbPool, tracker }) => {
    const ids = tracker.getTrackedApplicantIds();
    if (ids.length > 0) {
      // the audit is immutable: fixture cleanup bypasses the guard trigger for this session only
      const conn = await dbPool.connect();
      try {
        await conn.query("set session_replication_role = replica");
        await conn.query("delete from public.belehrung_transfer_resolutions where applicant_id = any($1::uuid[])", [ids]);
      } finally {
        await conn.query("reset session_replication_role").catch(() => undefined);
        conn.release();
      }
    }
    await cleanupDashboardData(dbPool, ids);
  });

  test("an ordinary Office account sees the Typ column but no Erledigt action", async ({ page, serviceClient, dbPool, tracker }) => {
    const recon = await seedDashboardApplicant(serviceClient, dbPool, tracker, { branch: "Mannheim", zvooveOfficeId: MANNHEIM_OFFICE, state: "reconciliation" });
    await signIn(page, officeEmail);
    await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
    await page.goto("/office/belehrungen?view=osh_fehler");
    const row = page.locator('tr[data-reason="reconciliation_required"]').filter({ hasText: recon.personalnummer });
    await expect(row.getByTestId("transfer-kind")).toContainText("OSH-Termine");
    await expect(page.getByRole("columnheader", { name: "Typ" })).toBeVisible();
    await expect(page.getByTestId("resolve-transfer-error")).toHaveCount(0);
  });

  test("an Administrator closes one error with a mandatory reason: it leaves the list and the counter, the audit keeps the original error", async ({
    page, serviceClient, dbPool, tracker,
  }) => {
    const recon = await seedDashboardApplicant(serviceClient, dbPool, tracker, { branch: "Mannheim", zvooveOfficeId: MANNHEIM_OFFICE, state: "reconciliation" });
    await signIn(page, adminEmail);
    await expect(page).toHaveURL(/\/office\/select-branch$/, { timeout: 15_000 });
    await page.getByRole("button", { name: "Mannheim", exact: true }).click();
    await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });

    await page.goto("/office/belehrungen?view=osh_fehler");
    const tab = page.getByTestId("monitor-tab-osh_fehler");
    const counter = async () => Number((await tab.innerText()).replace(/\D+/g, " ").trim().split(" ").pop());
    const before = await counter();
    const row = page.locator('tr[data-reason="reconciliation_required"]').filter({ hasText: recon.personalnummer });
    await row.getByTestId("resolve-transfer-error").click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("als an zvoove übertragen");
    await dialog.getByRole("button", { name: "Als erledigt markieren" }).click();
    await expect(dialog.getByRole("alert")).toContainText("Grund");
    await dialog.getByLabel("Grund (Pflichtfeld)").fill("In zvoove von Hand geprüft");
    await dialog.getByRole("button", { name: "Als erledigt markieren" }).click();

    await expect(page.locator('tr[data-reason="reconciliation_required"]').filter({ hasText: recon.personalnummer })).toHaveCount(0, { timeout: 15_000 });
    await page.goto("/office/belehrungen?view=osh_fehler");
    expect(await counter()).toBe(before - 1);

    const audit = await dbPool.query(
      `select r.reason, r.previous_status, r.previous_error_code, e.status, e.zvoove_osh_id
         from public.belehrung_transfer_resolutions r join public.belehrung_osh_exports e on e.id = r.osh_export_id
        where r.applicant_id = $1`,
      [recon.applicantId],
    );
    expect(audit.rows).toEqual([{ reason: "In zvoove von Hand geprüft", previous_status: "reconciliation_required", previous_error_code: "duplicate_remote_records", status: "manually_resolved", zvoove_osh_id: null }]);

    // the employee page shows the transfer as "Manuell erledigt", not as transferred
    await page.goto(`/office/belehrungen/${recon.applicantId}`);
    await expect(page.getByTestId("belehrungen-transfer-resolutions")).toContainText("Manuell erledigt, nicht an zvoove übertragen");
    await expect(page.getByTestId("belehrungen-transfer-resolutions")).toContainText("In zvoove von Hand geprüft");
  });
});
