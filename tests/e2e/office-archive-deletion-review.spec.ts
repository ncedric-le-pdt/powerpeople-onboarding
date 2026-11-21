import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, saveValidPersonalData } from "../helpers/applicant-fixtures";

// Package 1c: the third Archive box "Löschprüfung". Scoped by a unique search marker so parallel specs cannot
// change the counts. The handoff row stands in for the retention job's output (the job's flag stays off).

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

/** The page must never scroll sideways: only the tables scroll inside their own container. */
async function expectNoSidewaysPageScroll(page: Page) {
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  expect(fits).toBe(true);
}

test.describe("Office archive Löschprüfung", () => {
  test.describe.configure({ mode: "serial" });

  test("three boxes, the Löschprüfung list, no deletion anywhere, and a hold removes the applicant at once", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const marker = `e2elp${randomUUID().slice(0, 8)}`;
    const applicant = await createSyntheticApplicant(serviceClient, { email: `${marker}-a@example.invalid` });
    tracker.track(applicant.applicantId);
    await saveValidPersonalData(serviceClient, applicant.applicantId, { firstName: `${marker}Anna`, lastName: "Pruefung" });
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() - interval '2 hours' where id = $1", [applicant.applicantId]);
    await dbPool.query("update public.applicant_profiles set is_eu_citizen = true, current_status = null where applicant_id = $1", [applicant.applicantId]);
    await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicant.applicantId });
    await dbPool.query(
      `insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id)
       select r.id, r.applicant_id from public.applicant_document_requirements r where r.applicant_id = $1`,
      [applicant.applicantId],
    );
    await dbPool.query("select public.internal_archive_applicant($1, 'manual', null, 'E2E')", [applicant.applicantId]);
    await dbPool.query("update public.applicant_archives set archived_at = now() - interval '40 days' where applicant_id = $1", [applicant.applicantId]);
    await dbPool.query(
      "insert into public.applicant_retention_handoffs (applicant_id, period_archived_at, status, assessment) select applicant_id, archived_at, 'ready_for_review', '{}'::jsonb from public.applicant_archives where applicant_id = $1",
      [applicant.applicantId],
    );

    await loginOffice(page);
    await page.goto(`/office/archive?search=${marker}`);

    // three boxes, same scope as the tables
    await expect(page.getByTestId("archive-box-archive-count")).toHaveText("1");
    await expect(page.getByTestId("archive-box-retention-count")).toHaveText("0");
    await expect(page.getByTestId("archive-box-deletion_review-count")).toHaveText("1");
    await expect(page.getByTestId("archive-box-deletion_review")).toContainText("Löschprüfung");
    await expectNoSidewaysPageScroll(page);
    // all three boxes are visible without sideways scrolling
    for (const view of ["archive", "retention", "deletion_review"]) {
      await expect(page.getByTestId(`archive-box-${view}`)).toBeInViewport({ ratio: 0.1 });
    }

    // Löschprüfung opens the filtered list
    await page.getByTestId("archive-box-deletion_review").click();
    await expect(page).toHaveURL(/view=deletion_review/);
    await expect(page.getByTestId("archive-box-deletion_review")).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("note")).toContainText("keine Freigabe zur Löschung");
    const row = page.getByRole("row", { name: new RegExp(`${marker}Anna Pruefung`) });
    await expect(row).toBeVisible();
    await expect(row).toContainText("Mannheim");
    await expect(row).toContainText("40 Tage im Archiv");
    await expect(row).toContainText("Bereit zur Löschprüfung");
    await expect(row).toContainText("Keine offenen Punkte, keine aktive Sperre");
    expect(await page.getByRole("row").count()).toBe(2); // header + the one applicant == the box count
    await expectNoSidewaysPageScroll(page);

    // no deletion of any kind is offered; the only action is the existing restore
    await expect(page.getByRole("button", { name: /lösch/i })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /lösch/i }).filter({ hasNotText: "Löschprüfung" })).toHaveCount(0);
    await expect(row.getByRole("button")).toHaveCount(1);
    await expect(row.getByRole("button", { name: /wiederherstellen/ })).toBeVisible();

    // it is a subset of Archiv and not in Retention
    await page.getByTestId("archive-box-retention").click();
    await expect(page.getByText(`${marker}Anna Pruefung`)).toHaveCount(0);
    await page.getByTestId("archive-box-archive").click();
    await expect(page.getByRole("row", { name: new RegExp(`${marker}Anna Pruefung`) })).toBeVisible();

    // a legal hold appears: gone from Löschprüfung at once (live), still in Archiv
    await dbPool.query("insert into public.applicant_retention_holds (applicant_id, reason) values ($1, 'Rechtsstreit')", [applicant.applicantId]);
    await page.goto(`/office/archive?search=${marker}`);
    await expect(page.getByTestId("archive-box-deletion_review-count")).toHaveText("0");
    await expect(page.getByTestId("archive-box-archive-count")).toHaveText("1");
    await page.getByTestId("archive-box-deletion_review").click();
    await expect(page.getByText("Keine Ergebnisse")).toBeVisible();
    await expect(page.getByText(`${marker}Anna Pruefung`)).toHaveCount(0);
  });

  test("an empty Löschprüfung view explains itself and keeps the filters", async ({ page }) => {
    await loginOffice(page);
    await page.goto(`/office/archive?view=deletion_review&search=${randomUUID()}`);
    await expect(page.getByText("Keine Ergebnisse")).toBeVisible();
    await expect(page.getByTestId("archive-box-deletion_review-count")).toHaveText("0");
    await expect(page.getByRole("note")).toContainText("keine Freigabe zur Löschung");
    await expectNoSidewaysPageScroll(page);
  });
});
