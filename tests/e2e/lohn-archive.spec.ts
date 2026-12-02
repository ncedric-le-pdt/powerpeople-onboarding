import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, saveValidPersonalData } from "../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../helpers/office-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../helpers/lohn-fixtures";

// Lohn Archiv / Aufbewahrung / Löschprüfung: the Office lifecycle data in the Lohn portal, branch-scoped,
// with search, find-in-table, pagination chrome and a detail view. Management (restore etc.) is covered by
// lohn-archive-management.spec.ts.

const LOHN_PASSWORD = "Lohn-E2E-Password-1!";
const lohnEmail = generateSyntheticLohnEmail();
const otherBranchEmail = generateSyntheticLohnEmail();
const officeOnlyEmail = generateSyntheticOfficeEmail();

async function loginLohn(page: Page, email = lohnEmail): Promise<void> {
  await page.goto("/lohn/login");
  await page.getByLabel("E-Mail-Adresse").fill(email);
  await page.getByLabel("Passwort").fill(LOHN_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/lohn$/, { timeout: 15_000 });
}

test.describe("Lohn archive", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({ serviceClient }) => {
    await ensureTestLohnUser(serviceClient, { email: lohnEmail, password: LOHN_PASSWORD, fullName: "Lena Lohn" });
    await ensureTestLohnUser(serviceClient, { email: otherBranchEmail, password: LOHN_PASSWORD, fullName: "Hanna Hannover", branch: "Hannover" });
  });

  test.afterEach(async ({ dbPool }) => {
    await dbPool.query("update public.applicant_lifecycle_settings set value = 'false' where key = 'lifecycle_routing_enabled'");
  });

  test.afterAll(async ({ serviceClient }) => {
    await deleteTestOfficeUser(serviceClient, officeOnlyEmail);
    await deleteTestLohnUser(serviceClient, lohnEmail);
    await deleteTestLohnUser(serviceClient, otherBranchEmail);
  });

  test("anonymous visitors and Office-only users are sent to the Lohn login", async ({ page, serviceClient }) => {
    await page.goto("/lohn/archive");
    await expect(page).toHaveURL(/\/lohn\/login$/);
    await ensureTestOfficeUser(serviceClient, { email: officeOnlyEmail, password: LOHN_PASSWORD });
    await page.goto("/lohn/login");
    await page.getByLabel("E-Mail-Adresse").fill(officeOnlyEmail);
    await page.getByLabel("Passwort").fill(LOHN_PASSWORD);
    await page.getByRole("button", { name: "Anmelden" }).click();
    await expect(page).not.toHaveURL(/\/lohn$/);
    await page.goto("/lohn/archive");
    await expect(page).toHaveURL(/\/lohn\/login$/);
  });

  test("the three views, search, find-in-table and the read-only detail view; another branch sees nothing", async ({
    page,
    browser,
    serviceClient,
    dbPool,
    tracker,
  }, testInfo) => {
    const marker = `lz${randomUUID().slice(0, 8)}`;
    async function archivedApplicant(firstName: string, options: { stageDaysAgo: number; withOpenDocuments: boolean; branch?: "Mannheim" | "Hannover" }) {
      const created = await createSyntheticApplicant(serviceClient, { email: `${marker}-${firstName.toLowerCase()}@example.invalid` });
      tracker.track(created.applicantId);
      await saveValidPersonalData(serviceClient, created.applicantId, { firstName: `${marker}${firstName}`, lastName: "Archiv", nationality: "Deutschland", branch: options.branch ?? "Mannheim" });
      await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() - interval '1 hour' where id = $1", [created.applicantId]);
      await dbPool.query(
        "update public.applicant_profiles set is_eu_citizen = true, current_status = null, iban = 'DE89370400440532013000', account_holder = 'Test Halter', tax_id = '12345678901', social_security_number = '12 345678 A 123' where applicant_id = $1",
        [created.applicantId],
      );
      await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: created.applicantId });
      if (!options.withOpenDocuments) {
        await dbPool.query(
          `insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id)
           select r.id, r.applicant_id from public.applicant_document_requirements r where r.applicant_id = $1 on conflict do nothing`,
          [created.applicantId],
        );
      }
      await dbPool.query("select public.internal_archive_applicant($1, 'manual', null)", [created.applicantId]);
      await dbPool.query(
        `update public.applicant_archives set archived_at = now() - ($2::numeric * interval '1 day'), inactive_since = now() - (($2::numeric + 5) * interval '1 day') where applicant_id = $1`,
        [created.applicantId, options.stageDaysAgo],
      );
      return created.applicantId;
    }

    const inArchive = await archivedApplicant("Anna", { stageDaysAgo: 10, withOpenDocuments: false });
    const inRetention = await archivedApplicant("Berta", { stageDaysAgo: 40, withOpenDocuments: true });
    const inDeletionReview = await archivedApplicant("Carla", { stageDaysAgo: 40, withOpenDocuments: false });
    const otherBranch = await archivedApplicant("Hanno", { stageDaysAgo: 10, withOpenDocuments: false, branch: "Hannover" });
    await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'lifecycle_routing_enabled'");
    await dbPool.query("select public.internal_run_applicant_lifecycle_routing(100, now(), $1::uuid[])", [[inArchive, inRetention, inDeletionReview, otherBranch]]);

    await loginLohn(page);
    if (testInfo.project.name.includes("mobile")) {
      await page.goto("/lohn/archive"); // the sidebar is behind the menu button on a phone
    } else {
      await page.getByRole("link", { name: "Archiv", exact: true }).click();
    }
    await expect(page).toHaveURL(/\/lohn\/archive$/);
    await expect(page.getByRole("heading", { name: "Archiv", exact: true })).toBeVisible();

    // Archiv view: only this branch's applicant in that stage
    await page.goto(`/lohn/archive?search=${marker}`);
    const annaRow = page.getByRole("row", { name: new RegExp(`${marker}Anna Archiv`) });
    await expect(annaRow).toBeVisible();
    await expect(annaRow).toContainText("Nicht exportiert");
    // compact date cell: the explanation is behind the date, not in the row; tables never carry bank/tax values
    await expect(annaRow.getByTestId("archive-date-details")).toBeHidden();
    await expect(annaRow.getByRole("button", { name: /Details zur Archivierung/ })).toBeVisible();
    await expect(annaRow.getByTestId("aufbewahrung-dates")).toContainText("Aktuelle Archivierung seit");
    const listText = await page.locator("main").innerText();
    expect(listText).not.toContain("DE89");
    expect(listText).not.toContain("12345678901");
    await expect(page.getByText(`${marker}Hanno`)).toHaveCount(0);
    await expect(annaRow.getByRole("button", { name: /wiederherstellen/ })).toBeVisible();
    await expect(page.getByTestId("archive-box-archive-count")).toHaveText("1");
    // Aufbewahrung is not a stage of the normal Lohn lifecycle: no box; rows already there stay reachable by a notice
    await expect(page.getByTestId("archive-box-retention")).toHaveCount(0);
    await expect(page.getByTestId("legacy-retention-notice")).toContainText("1 Person");
    await expect(page.getByTestId("archive-box-deletion_review-count")).toHaveText("1");

    // find-in-table on the shared component, backed by the Lohn endpoint
    await page.getByTestId("find-input").fill(marker);
    await expect(page.getByTestId("find-counter")).toHaveText("1 / 1");
    await expect(annaRow).toHaveAttribute("data-find-active", "true");

    // Altbestand Aufbewahrung: open issue is explained
    await page.getByRole("link", { name: "Altbestand ansehen" }).click();
    await expect(page).toHaveURL(/view=retention/);
    await expect(page.getByTestId("legacy-retention-banner")).toBeVisible();
    const berta = page.getByRole("row", { name: new RegExp(`${marker}Berta Archiv`) });
    await expect(berta).toBeVisible();
    await expect(berta).toContainText("Prüfung offen");
    await expect(berta.getByRole("button", { name: /abschließen/ })).toBeVisible();
    await expect(berta.getByRole("button", { name: /wiederherstellen/ })).toBeVisible();

    // Löschprüfung: review note, selection, a Löschen button that is disabled
    await page.goto(`/lohn/archive?view=deletion_review&search=${marker}`);
    await expect(page.getByRole("note").filter({ hasText: "keine Freigabe zur Löschung" })).toBeVisible();
    await expect(page.getByRole("row", { name: new RegExp(`${marker}Carla Archiv`) })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: /Handoff|Übergabe/ })).toHaveCount(0); // retention_handoff_enabled is false
    await expect(page.getByTestId("bulk-action-delete")).toBeDisabled(); // selection exists, Löschen never works yet

    // Detail view from the name link: lifecycle, identity, documents, bank and tax data in full; Wiederherstellen
    await page.getByRole("link", { name: `${marker}Carla Archiv` }).click();
    await expect(page).toHaveURL(new RegExp(`/lohn/archive/${inDeletionReview}`));
    await expect(page.getByTestId("lifecycle-location")).toHaveText("Löschprüfung");
    await expect(page.getByRole("heading", { name: `${marker}Carla Archiv` })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Unterlagen", exact: true })).toBeVisible();
    const bodyText = await page.locator("main").innerText();
    expect(bodyText).toContain("DE89 3704 0044 0532 0130 00");
    expect(bodyText).toContain("Test Halter");
    expect(bodyText).toContain("12345678901");
    expect(bodyText).not.toContain("12 345678 A 123"); // social security number is not part of this view
    await expect(page.getByRole("button", { name: "Wiederherstellen" })).toBeVisible();
    await page.getByRole("link", { name: "Zurück zur Löschprüfung" }).click();
    await expect(page).toHaveURL(/view=deletion_review/);

    // Branch isolation, including direct URLs and the find endpoint
    const other = await browser.newPage();
    await loginLohn(other, otherBranchEmail);
    await other.goto(`/lohn/archive?search=${marker}`);
    await expect(other.getByText(`${marker}Anna`)).toHaveCount(0);
    await expect(other.getByRole("row", { name: new RegExp(`${marker}Hanno Archiv`) })).toBeVisible();
    const foreign = await other.goto(`/lohn/archive/${inArchive}`);
    expect(foreign?.status()).toBe(404);
    await expect(other.getByRole("heading", { name: "Bewerber:in nicht gefunden" })).toBeVisible();
    const find = await other.request.get(`/api/lohn/find?source=lohn-archive&term=${marker}`);
    const body = (await find.json()) as { matches: { id: string }[] };
    expect(body.matches.map((m) => m.id)).toEqual([otherBranch]);
    await other.close();

    // The find endpoint refuses an unauthenticated caller and unknown sources
    const anonymous = await browser.newContext();
    expect((await anonymous.request.get(`/api/lohn/find?source=lohn-archive&term=x`)).status()).toBe(401);
    await anonymous.close();
    expect((await page.request.get(`/api/lohn/find?source=archive&term=x`)).status()).toBe(400);
  });

  test("an active (not archived) applicant has no Lohn archive detail", async ({ page, serviceClient, tracker }) => {
    const created = await createSyntheticApplicant(serviceClient);
    tracker.track(created.applicantId);
    await saveValidPersonalData(serviceClient, created.applicantId, {});
    await loginLohn(page);
    const response = await page.goto(`/lohn/archive/${created.applicantId}`);
    expect(response?.status()).toBe(404);
    const invalid = await page.goto("/lohn/archive/not-a-uuid");
    expect(invalid?.status()).toBe(404);
  });
});
