import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { completeEuApplicantProfile, createSyntheticApplicant, saveValidPersonalData } from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../helpers/office-fixtures";
import { ensureTestAdminUser, setOfficeUserActive } from "../helpers/admin-fixtures";
import { createTestDatabasePool, createTestServiceRoleClient } from "../helpers/database";

// ADM-01 rollback scenario. Run ONLY through scripts/adm-01/verify-old-app.sh, which executes this file
// inside a copy of the PREVIOUS application against a database that already has M1. It is not part of
// `npm run test:e2e` (testDir is tests/e2e).

const PASSWORD = "Rollback-E2E-Password-1!";
const adminEmail = generateSyntheticOfficeEmail();
const officeEmail = generateSyntheticOfficeEmail();

async function signIn(page: Page, email: string): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(email);
  await page.getByLabel("Passwort").fill(PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
}

test.describe("previous application on the M1 schema", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async () => {
    const client = createTestServiceRoleClient();
    const pool = createTestDatabasePool();
    try {
      const admin = await ensureTestAdminUser(client, pool, { email: adminEmail, password: PASSWORD });
      await setOfficeUserActive(pool, admin.userId, false);
      await ensureTestOfficeUser(client, { email: officeEmail, password: PASSWORD, branch: "Mannheim" });
    } finally {
      await pool.end();
    }
  });

  test.afterAll(async () => {
    const client = createTestServiceRoleClient();
    for (const email of [adminEmail, officeEmail]) await deleteTestOfficeUser(client, email);
  });

  test("a deactivated Administrator is not accepted", async ({ page }) => {
    await signIn(page, adminEmail);
    await expect(page.getByRole("alert").filter({ hasText: "E-Mail-Adresse oder Passwort ist falsch." })).toBeVisible();
    await expect(page).toHaveURL(/\/office\/login$/);
    await page.goto("/office/applicants");
    await expect(page).toHaveURL(/\/office\/login$/);
  });

  test("an Office user works as before; the two restricted actions are refused and write nothing", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const marker = `e2erb${randomUUID().slice(0, 8)}`;
    const { applicantId } = await createSyntheticApplicant(serviceClient, { email: `${marker}@example.invalid` });
    tracker.track(applicantId);
    await completeEuApplicantProfile(serviceClient, applicantId, { employmentV2: true });
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicantId, { firstName: marker, lastName: "Rollback" }));
    expectRpcSuccess(
      await serviceClient.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: true,
        p_privacy_notice_version: "test-v1",
      }),
    );

    await signIn(page, officeEmail);
    await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
    await page.goto(`/office/applicants/${applicantId}`);
    await expect(page.getByRole("main").getByText(marker).first()).toBeVisible();

    await page.goto("/office/updates");
    const row = page.locator(`li[data-record-id="${applicantId}"]`);
    await row.getByRole("button", { name: /als erledigt markieren/ }).first().click();
    await row.getByRole("button", { name: "Bestätigen" }).click();
    await expect(row.getByRole("alert")).toBeVisible();

    await row.getByRole("button", { name: /als nicht erforderlich markieren/ }).first().click();
    await row.getByTestId("not-required-confirmation").getByRole("button").first().click();
    await expect(row.getByTestId("not-required-confirmation").locator("..").getByRole("alert")).toBeVisible();

    const { rows } = await dbPool.query(
      `select (select count(*)::int from public.applicant_document_requirement_completions where applicant_id = $1)
            + (select count(*)::int from public.applicant_document_requirement_waivers where applicant_id = $1) as n`,
      [applicantId],
    );
    expect(rows[0].n).toBe(0);
  });
});
