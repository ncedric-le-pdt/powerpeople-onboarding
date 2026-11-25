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

  test("three boxes, the Löschprüfung list with selection, a permanently disabled Löschen button, and a hold removes an applicant at once", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const marker = `e2elp${randomUUID().slice(0, 8)}`;

    async function seedReady(suffix: string, lastName: string): Promise<string> {
      const applicant = await createSyntheticApplicant(serviceClient, { email: `${marker}-${suffix}@example.invalid` });
      tracker.track(applicant.applicantId);
      await saveValidPersonalData(serviceClient, applicant.applicantId, { firstName: `${marker}${suffix}`, lastName });
      await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() - interval '2 hours' where id = $1", [applicant.applicantId]);
      await dbPool.query("update public.applicant_profiles set is_eu_citizen = true, current_status = null where applicant_id = $1", [applicant.applicantId]);
      await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicant.applicantId });
      await dbPool.query(
        `insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id)
         select r.id, r.applicant_id from public.applicant_document_requirements r where r.applicant_id = $1`,
        [applicant.applicantId],
      );
      await dbPool.query("select public.internal_archive_applicant($1, 'manual', null, 'E2E')", [applicant.applicantId]);
      await dbPool.query("update public.applicant_archives set archived_at = now() - interval '40 days', inactive_since = now() - interval '45 days' where applicant_id = $1", [applicant.applicantId]);
      await dbPool.query("select public.internal_route_applicant_lifecycle($1)", [applicant.applicantId]);
      await dbPool.query(
        "insert into public.applicant_retention_handoffs (applicant_id, period_archived_at, status, assessment) select applicant_id, archived_at, 'ready_for_review', '{}'::jsonb from public.applicant_archives where applicant_id = $1",
        [applicant.applicantId],
      );
      return applicant.applicantId;
    }
    const firstId = await seedReady("A", "Pruefung");
    await seedReady("B", "Zweite");

    await loginOffice(page);
    await page.goto(`/office/archive?search=${marker}`);

    // three boxes, same scope as the tables
    await expect(page.getByTestId("archive-box-archive-count")).toHaveText("0");
    await expect(page.getByTestId("archive-box-retention-count")).toHaveText("0");
    await expect(page.getByTestId("archive-box-deletion_review-count")).toHaveText("2");
    await expect(page.getByTestId("archive-box-deletion_review")).toContainText("Löschprüfung");
    await expectNoSidewaysPageScroll(page);
    for (const view of ["archive", "retention", "deletion_review"]) {
      await expect(page.getByTestId(`archive-box-${view}`)).toBeInViewport({ ratio: 0.1 });
    }

    // Löschprüfung opens the filtered list
    await page.getByTestId("archive-box-deletion_review").click();
    await expect(page).toHaveURL(/view=deletion_review/);
    await expect(page.getByTestId("archive-box-deletion_review")).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("note")).toContainText("keine Freigabe zur Löschung");
    const row = page.getByRole("row", { name: new RegExp(`${marker}A Pruefung`) });
    await expect(row).toBeVisible();
    await expect(row).toContainText("Mannheim");
    await expect(row).toContainText("40 Tage im Archiv");
    // retention_handoff_enabled is false: no technical handoff column or explanation
    await expect(page.getByRole("columnheader", { name: /Handoff|Übergabe/ })).toHaveCount(0);
    await expect(row).not.toContainText("Noch nicht übergeben");
    await expect(row).not.toContainText("Keine offenen Punkte, keine aktive Sperre");
    expect(await page.getByRole("row").count()).toBe(3); // header + the two applicants == the box count
    await expectNoSidewaysPageScroll(page);

    // selection: individual checkboxes, select all for the page, a count, and a visible but disabled Löschen
    const mutating: string[] = [];
    page.on("request", (request) => {
      if (request.method() !== "GET" && request.method() !== "HEAD") mutating.push(`${request.method()} ${request.url()}`);
    });
    const count = page.getByTestId("selection-count");
    const del = page.getByTestId("bulk-action-delete");
    await expect(count).toHaveText("Keine Person ausgewählt");
    await expect(del).toBeVisible();
    await expect(del).toBeDisabled();
    await expect(del).toContainText("Löschen (0)");
    await expect(page.getByTestId("bulk-action-delete-reason")).toContainText("Löschen ist noch nicht verfügbar");
    await expect(page.getByTestId("bulk-action-delete-reason")).toContainText("nicht freigegeben");
    await expectNoSidewaysPageScroll(page);

    await page.getByRole("checkbox", { name: new RegExp(`${marker}A Pruefung auswählen`) }).check();
    await expect(count).toHaveText("1 Person ausgewählt");
    await expect(del).toContainText("Löschen (1)");
    await expect(del).toBeDisabled();

    await page.getByRole("checkbox", { name: "Alle auf dieser Seite auswählen" }).check();
    await expect(count).toHaveText("2 Personen ausgewählt");
    await expect(page.getByTestId("select-row").first()).toBeChecked();
    await expect(page.getByTestId("select-row").nth(1)).toBeChecked();
    await expect(del).toContainText("Löschen (2)");
    await expect(del).toBeDisabled();
    await expectNoSidewaysPageScroll(page);

    await page.getByRole("checkbox", { name: new RegExp(`${marker}B Zweite auswählen`) }).uncheck();
    await expect(count).toHaveText("1 Person ausgewählt");
    await page.getByRole("checkbox", { name: "Alle auf dieser Seite auswählen" }).check();
    await page.getByRole("checkbox", { name: "Alle auf dieser Seite auswählen" }).uncheck();
    await expect(count).toHaveText("Keine Person ausgewählt");

    // the disabled button cannot trigger anything, and nothing in the database was removed
    await page.getByRole("checkbox", { name: "Alle auf dieser Seite auswählen" }).check();
    await del.click({ force: true });
    await expect(page.getByTestId("select-row")).toHaveCount(2);
    expect(mutating).toEqual([]);
    const intact = await dbPool.query("select count(*)::int as n from public.applicant_archives where applicant_id = $1", [firstId]);
    expect(intact.rows[0].n).toBe(1);
    await expect(page.getByRole("button", { name: /lösch/i })).toHaveCount(1); // only the disabled one
    await expect(row.getByRole("button")).toHaveCount(1); // the row offers only the existing restore
    await expect(row.getByRole("button", { name: /wiederherstellen/ })).toBeVisible();

    // one location only: neither in Aufbewahrung nor in Archiv
    await page.getByTestId("archive-box-retention").click();
    await expect(page.getByText(`${marker}A Pruefung`)).toHaveCount(0);
    await page.getByTestId("archive-box-archive").click();
    await expect(page.getByText(`${marker}A Pruefung`)).toHaveCount(0);

    // a legal hold appears: gone from Löschprüfung at once (live), still in Archiv; the other one remains
    await dbPool.query("insert into public.applicant_retention_holds (applicant_id, reason) values ($1, 'Rechtsstreit')", [firstId]);
    await page.goto(`/office/archive?search=${marker}&view=deletion_review`);
    await expect(page.getByTestId("archive-box-deletion_review-count")).toHaveText("1");
    await expect(page.getByTestId("archive-box-retention-count")).toHaveText("1"); // the hold puts it in Aufbewahrung at once
    await expect(page.getByText(`${marker}A Pruefung`)).toHaveCount(0);
    await expect(page.getByRole("row", { name: new RegExp(`${marker}B Zweite`) })).toBeVisible();
    await expect(count).toHaveText("Keine Person ausgewählt"); // a fresh page starts without a selection
  });

  test("an empty Löschprüfung view explains itself and keeps the filters", async ({ page }) => {
    await loginOffice(page);
    await page.goto(`/office/archive?view=deletion_review&search=${randomUUID()}`);
    await expect(page.getByText("Keine Ergebnisse")).toBeVisible();
    await expect(page.getByTestId("archive-box-deletion_review-count")).toHaveText("0");
    await expect(page.getByRole("note")).toContainText("keine Freigabe zur Löschung");
    await expect(page.getByTestId("bulk-action-delete")).toHaveCount(0); // no table, no selection bar
    await expectNoSidewaysPageScroll(page);
  });
});
