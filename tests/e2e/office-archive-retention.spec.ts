import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, saveValidPersonalData } from "../helpers/applicant-fixtures";

// Package 1b: the Archiv / Retention count boxes and tables, "Prüfung abschließen" and Wiederherstellen.
// Every assertion is scoped by a unique search marker so parallel specs cannot change the counts:
// the boxes and tables share one database scope, so with the marker both read exactly this applicant.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Office archive retention review", () => {
  test.describe.configure({ mode: "serial" });

  test("two count boxes, the Retention table, Prüfung abschließen (stays in Archiv) and Wiederherstellen", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const marker = `e2eret${randomUUID().slice(0, 8)}`;
    const applicant = await createSyntheticApplicant(serviceClient, { email: `${marker}-a@example.invalid` });
    tracker.track(applicant.applicantId);
    await saveValidPersonalData(serviceClient, applicant.applicantId, { firstName: `${marker}Anna`, lastName: "Retention" });
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() - interval '2 hours' where id = $1", [applicant.applicantId]);
    await dbPool.query("update public.applicant_profiles set is_eu_citizen = true, current_status = null where applicant_id = $1", [applicant.applicantId]);
    await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicant.applicantId });
    await dbPool.query("select public.internal_archive_applicant($1, 'manual', null, 'E2E')", [applicant.applicantId]);
    await dbPool.query("update public.applicant_archives set archived_at = now() - interval '40 days', inactive_since = now() - interval '45 days' where applicant_id = $1", [applicant.applicantId]);
    await dbPool.query("select public.internal_route_applicant_lifecycle($1)", [applicant.applicantId]);

    await loginOffice(page);
    await page.goto(`/office/archive?search=${marker}`);
    await expect(page.getByRole("heading", { name: "Archiv", exact: true })).toBeVisible();

    // Box 1 and Box 2 with the same search scope as the table below them
    // one canonical location: 45 days of inactivity put the applicant in Aufbewahrung, not in Archiv
    await expect(page.getByTestId("archive-box-archive-count")).toHaveText("0");
    await expect(page.getByTestId("archive-box-retention-count")).toHaveText("1");

    // Box 2 opens the Retention table with the same applicant
    await page.getByTestId("archive-box-retention").click();
    await expect(page).toHaveURL(/view=retention/);
    await expect(page.getByTestId("archive-box-retention")).toHaveAttribute("aria-current", "page");
    const retentionRow = page.getByRole("row", { name: new RegExp(`${marker}Anna Retention`) });
    await expect(retentionRow).toBeVisible();
    await expect(retentionRow).toContainText("Infektionsschutz"); // the missing document
    await expect(retentionRow).toContainText("Prüfung offen");
    expect(await page.getByRole("row").count()).toBe(2); // header + the one applicant == the box count

    // Prüfung abschließen needs a note
    await retentionRow.getByRole("button", { name: /Prüfung für .* abschließen/ }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("bleibt in der Aufbewahrung");
    await dialog.getByRole("button", { name: "Prüfung abschließen" }).click();
    await expect(dialog.getByRole("alert")).toContainText("Begründung");
    await dialog.getByLabel(/Begründung/).fill("Dokument wird nicht mehr benötigt");
    await dialog.getByRole("button", { name: "Prüfung abschließen" }).click();
    await expect(dialog).toBeHidden();

    // The recorded decision is history; the document is still missing, so the applicant stays in Aufbewahrung
    await expect(page.getByTestId("archive-box-retention-count")).toHaveText("1");
    await expect(page.getByTestId("archive-box-archive-count")).toHaveText("0");
    const afterRow = page.getByRole("row", { name: new RegExp(`${marker}Anna Retention`) });
    await expect(afterRow).toBeVisible();
    await expect(afterRow).toContainText("Prüfung abgeschlossen");
    await expect(afterRow).toContainText("Infektionsschutz"); // still missing, nothing was resolved by closing
    // and it is still listed in Aktualisierung, labelled with its location
    await page.goto("/office/updates");
    await page.getByRole("combobox").fill(marker);
    await expect(page.getByTestId("find-counter")).toHaveText("1 / 1");
    const queueRow = page.locator(`[data-record-id="${applicant.applicantId}"]`);
    await expect(queueRow).toContainText(`${marker}Anna Retention`);
    await expect(queueRow.getByTestId("lifecycle-badge")).toHaveText("Aufbewahrung");
    await page.goto(`/office/archive?view=retention&search=${marker}`);
    await afterRow.getByText("Abgeschlossene Prüfungen (1)").click();
    await expect(afterRow).toContainText("Dokument wird nicht mehr benötigt");

    const stored = await dbPool.query(
      "select status, resolution_kind, resolution_note from public.applicant_retention_reviews where applicant_id = $1",
      [applicant.applicantId],
    );
    expect(stored.rows).toEqual([{ status: "resolved", resolution_kind: "office", resolution_note: "Dokument wird nicht mehr benötigt" }]);

    // Wiederherstellen removes it from both views; the review history stays in the database
    await afterRow.getByRole("button", { name: /wiederherstellen/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Wiederherstellen" }).click();
    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(page.getByTestId("archive-box-archive-count")).toHaveText("0");
    await expect(page.getByTestId("archive-box-retention-count")).toHaveText("0");
    const kept = await dbPool.query("select count(*)::int as n from public.applicant_retention_reviews where applicant_id = $1", [applicant.applicantId]);
    expect(kept.rows[0].n).toBe(1);
  });

  test("an empty Retention view explains itself", async ({ page }) => {
    await loginOffice(page);
    await page.goto(`/office/archive?view=retention&search=${randomUUID()}`);
    await expect(page.getByText("Keine Ergebnisse")).toBeVisible();
    await expect(page.getByTestId("archive-box-retention-count")).toHaveText("0");
  });
});
