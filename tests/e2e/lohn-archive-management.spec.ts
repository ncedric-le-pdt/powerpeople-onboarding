import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, saveValidPersonalData } from "../helpers/applicant-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../helpers/lohn-fixtures";

// Archive management belongs exclusively to Lohn: Archiv navigation, search, detail page, Wiederherstellen,
// Aufbewahrung ("Prüfung abschließen") and Löschprüfung with its selection — and none of it exists in Office.
// Every assertion is scoped by a unique search marker so parallel specs cannot change the counts.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;
const LOHN_PASSWORD = "Lohn-E2E-Password-1!";
const lohnEmail = generateSyntheticLohnEmail();

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

async function loginLohn(page: Page): Promise<void> {
  await page.goto("/lohn/login");
  await page.getByLabel("E-Mail-Adresse").fill(lohnEmail);
  await page.getByLabel("Passwort").fill(LOHN_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/lohn$/, { timeout: 15_000 });
}

/** The page must never scroll sideways: only the tables scroll inside their own container. */
async function expectNoSidewaysPageScroll(page: Page) {
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  expect(fits).toBe(true);
}

test.describe("Lohn archive management", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({ serviceClient }) => {
    await ensureTestLohnUser(serviceClient, { email: lohnEmail, password: LOHN_PASSWORD, fullName: "Lena Lohn" });
  });

  test.afterAll(async ({ serviceClient }) => {
    await deleteTestLohnUser(serviceClient, lohnEmail);
  });

  test("Office has no archive: no navigation entry, /office/archive is a 404 and archive actions are not part of the Office detail page", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }, testInfo) => {
    const marker = `e2eoff${randomUUID().slice(0, 8)}`;
    const archived = await createSyntheticApplicant(serviceClient, { email: `${marker}-a@example.invalid` });
    tracker.track(archived.applicantId);
    await saveValidPersonalData(serviceClient, archived.applicantId, { firstName: `${marker}Anna`, lastName: "Archiviert" });
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() where id = $1", [archived.applicantId]);
    await dbPool.query("select public.internal_archive_applicant($1, 'manual', null)", [archived.applicantId]);

    await loginOffice(page);
    if (!testInfo.project.name.includes("mobile")) {
      await expect(page.getByRole("navigation").getByRole("link", { name: "Archiv", exact: true })).toHaveCount(0);
    }
    for (const path of ["/office/archive", "/office/archive?view=retention", "/office/archive?view=deletion_review"]) {
      const response = await page.goto(path);
      expect(response?.status(), path).toBe(404);
    }
    // the archived person is not in the active Office list, and their (read-only) detail page offers no archive action
    await page.goto(`/office/applicants?search=${marker}`);
    await expect(page.getByText(`${marker}Anna Archiviert`)).toHaveCount(0);
    await page.goto(`/office/applicants/${archived.applicantId}`);
    await expect(page.getByRole("status").filter({ hasText: "Archiviert seit" })).toBeVisible();
    await expect(page.getByRole("button", { name: /wiederherstellen|archivieren/i })).toHaveCount(0);
  });

  test("Office archives an applicant that has not been exported (reason required, confirmed), but gets no archive button for an exported one; Lohn then sees it in the Archiv", async ({
    page,
    browser,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const marker = `e2eoa${randomUUID().slice(0, 8)}`;
    async function seed(suffix: string, exported: boolean): Promise<string> {
      const created = await createSyntheticApplicant(serviceClient, { email: `${marker}-${suffix}@example.invalid` });
      tracker.track(created.applicantId);
      await saveValidPersonalData(serviceClient, created.applicantId, { firstName: `${marker}${suffix}`, lastName: "Manuell" });
      await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() - interval '1 hour' where id = $1", [created.applicantId]);
      if (exported) {
        await dbPool.query(
          "insert into public.applicant_office_workflow (applicant_id, status) values ($1, 'exported') on conflict (applicant_id) do update set status = 'exported'",
          [created.applicantId],
        );
      }
      return created.applicantId;
    }
    const open = await seed("Offen", false);
    const exported = await seed("Exportiert", true);

    await loginOffice(page);
    // exported to Lohn: Office offers no archive action
    await page.goto(`/office/applicants/${exported}`);
    await expect(page.getByRole("heading", { name: `${marker}Exportiert Manuell` })).toBeVisible();
    await expect(page.getByRole("button", { name: /archivieren/i })).toHaveCount(0);

    // not exported: archive with confirmation and a mandatory reason
    await page.goto(`/office/applicants/${open}`);
    await page.getByRole("button", { name: `${marker}Offen Manuell archivieren` }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Archivieren" }).click();
    await expect(dialog.getByRole("alert")).toContainText("Grund");
    await dialog.getByLabel(/Grund/).fill("Hat sich nicht gemeldet");
    await dialog.getByRole("button", { name: "Archivieren" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Archiviert seit" })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: /wiederherstellen|archivieren/i })).toHaveCount(0);

    const stored = await dbPool.query("select source, reason, (select count(*) from public.office_users o where o.id = archived_by)::int as by_office from public.applicant_archives where applicant_id = $1", [open]);
    expect(stored.rows).toEqual([{ source: "manual", reason: "Hat sich nicht gemeldet", by_office: 1 }]);
    expect((await dbPool.query("select 1 from public.applicant_archives where applicant_id = $1", [exported])).rowCount).toBe(0);

    // Lohn sees the archived applicant in its Archiv and can restore it
    const lohn = await browser.newPage();
    await loginLohn(lohn);
    await lohn.goto(`/lohn/archive?search=${marker}`);
    await expect(lohn.getByRole("row", { name: new RegExp(`${marker}Offen Manuell`) })).toBeVisible();
    await expect(lohn.getByText(`${marker}Exportiert`)).toHaveCount(0);
    await lohn.close();
  });

  test("an archived applicant is hidden from the active Office list, listed and searchable in the Lohn Archiv, and can be restored by Lohn", async ({
    page,
    browser,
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

    await loginLohn(page);
    const mobile = testInfo.project.name.includes("mobile");
    if (mobile) {
      await page.goto("/lohn/archive");
    } else {
      await page.getByRole("link", { name: "Archiv", exact: true }).click();
      await expect(page).toHaveURL(/\/lohn\/archive$/);
    }
    await expect(page.getByRole("heading", { name: "Archiv", exact: true })).toBeVisible();

    // find-in-table: the Archiv keeps its rows; the first hit is selected, marked and in view
    await page.goto(`/lohn/archive?search=${marker}`);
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

    // Restore dialog: cancel keeps it archived
    await row.getByRole("button", { name: /wiederherstellen/ }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("kein Export gestartet");
    await dialog.getByRole("button", { name: "Abbrechen" }).click();
    await expect(dialog).toBeHidden();
    expect((await dbPool.query("select 1 from public.applicant_archives where applicant_id = $1", [archived.applicantId])).rowCount).toBe(1);

    // The detail page offers Wiederherstellen as well; restoring from there returns to the Archiv list
    await page.getByRole("link", { name: `${marker}Anna Archiviert` }).click();
    await expect(page).toHaveURL(new RegExp(`/lohn/archive/${archived.applicantId}`));
    await expect(page.getByTestId("lifecycle-location")).toBeVisible();
    await page.getByRole("button", { name: "Wiederherstellen" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Wiederherstellen" }).click();
    await expect(page).toHaveURL(/\/lohn\/archive$/, { timeout: 15_000 });

    await page.goto(`/lohn/archive?search=${marker}`);
    await expect(page.getByText(`${marker}Anna Archiviert`)).toHaveCount(0);

    // audited: the acting user is the Lohn user, the data and history are unchanged
    const events = await dbPool.query(
      "select event_type, actor from public.applicant_archive_events where applicant_id = $1 order by created_at",
      [archived.applicantId],
    );
    expect(events.rows.map((e) => e.event_type)).toEqual(["archived", "restored"]);
    const { rows: lohnUser } = await dbPool.query("select id from public.lohn_users where lower((select email from auth.users u where u.id = lohn_users.id)) = lower($1)", [lohnEmail]);
    expect(events.rows[1].actor).toBe(lohnUser[0].id);

    // and Office sees the person again in its active list
    const office = await browser.newPage();
    await loginOffice(office);
    await office.goto(`/office/applicants?search=${marker}`);
    await expect(office.getByRole("row", { name: new RegExp(`${marker}Anna Archiviert`) })).toBeVisible();
    await office.close();
  });

  test("Aufbewahrung: two count boxes, the Retention table, Prüfung abschließen (stays in Archiv) and Wiederherstellen; Office still sees the open document in Aktualisierung", async ({
    page,
    browser,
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

    await loginLohn(page);
    await page.goto(`/lohn/archive?search=${marker}`);
    await expect(page.getByRole("heading", { name: "Archiv", exact: true })).toBeVisible();

    // one canonical location: 45 days of inactivity put the applicant in the legacy Aufbewahrung stage, not in Archiv.
    // Lohn has no Aufbewahrung box any more; the row stays reachable through the legacy notice.
    await expect(page.getByTestId("archive-box-archive-count")).toHaveText("0");
    await expect(page.getByTestId("archive-box-retention")).toHaveCount(0);
    await expect(page.getByTestId("legacy-retention-notice")).toContainText("1 Person");

    await page.getByRole("link", { name: "Altbestand ansehen" }).click();
    await expect(page).toHaveURL(/view=retention/);
    await expect(page.getByTestId("legacy-retention-banner")).toBeVisible();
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
    await expect(page.getByTestId("archive-box-archive-count")).toHaveText("0");
    const afterRow = page.getByRole("row", { name: new RegExp(`${marker}Anna Retention`) });
    await expect(afterRow).toBeVisible();
    await expect(afterRow).toContainText("Prüfung abgeschlossen");
    await expect(afterRow).toContainText("Infektionsschutz");
    await afterRow.getByText("Abgeschlossene Prüfungen (1)").click();
    await expect(afterRow).toContainText("Dokument wird nicht mehr benötigt");

    const stored = await dbPool.query(
      "select status, resolution_kind, resolution_note, (select count(*) from public.lohn_users l where l.id = resolved_by)::int as by_lohn from public.applicant_retention_reviews where applicant_id = $1",
      [applicant.applicantId],
    );
    expect(stored.rows).toEqual([{ status: "resolved", resolution_kind: "office", resolution_note: "Dokument wird nicht mehr benötigt", by_lohn: 1 }]);

    // Office still sees the open document in Aktualisierung, labelled with its location (visibility, no archive actions)
    const office = await browser.newPage();
    await loginOffice(office);
    await office.goto("/office/updates");
    await office.getByRole("combobox").fill(marker);
    await expect(office.getByTestId("find-counter")).toHaveText("1 / 1");
    const queueRow = office.locator(`[data-record-id="${applicant.applicantId}"]`);
    await expect(queueRow).toContainText(`${marker}Anna Retention`);
    await expect(queueRow.getByTestId("lifecycle-badge")).toHaveText("Aufbewahrung");
    await office.close();

    // Wiederherstellen removes it from both views; the review history stays in the database
    await afterRow.getByRole("button", { name: /wiederherstellen/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Wiederherstellen" }).click();
    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(page.getByTestId("archive-box-archive-count")).toHaveText("0");
    await expect(page.getByRole("row", { name: new RegExp(`${marker}Anna Retention`) })).toHaveCount(0);
    const kept = await dbPool.query("select count(*)::int as n from public.applicant_retention_reviews where applicant_id = $1", [applicant.applicantId]);
    expect(kept.rows[0].n).toBe(1);
  });

  test("Löschprüfung: three boxes, the list with selection, a permanently disabled Löschen button, and a hold removes an applicant at once", async ({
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

    await loginLohn(page);
    await page.goto(`/lohn/archive?search=${marker}`);

    // two boxes (Archiv, Löschprüfung), same scope as the tables
    await expect(page.getByTestId("archive-box-archive-count")).toHaveText("0");
    await expect(page.getByTestId("archive-box-retention")).toHaveCount(0);
    await expect(page.getByTestId("archive-box-deletion_review-count")).toHaveText("2");
    await expect(page.getByTestId("archive-box-deletion_review")).toContainText("Löschprüfung");
    await expectNoSidewaysPageScroll(page);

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

    await page.getByRole("checkbox", { name: new RegExp(`${marker}A Pruefung auswählen`) }).check();
    await expect(count).toHaveText("1 Person ausgewählt");
    await expect(del).toContainText("Löschen (1)");
    await expect(del).toBeDisabled();
    await page.getByRole("checkbox", { name: "Alle auf dieser Seite auswählen" }).check();
    await expect(count).toHaveText("2 Personen ausgewählt");
    await expect(del).toContainText("Löschen (2)");
    await expect(del).toBeDisabled();
    await expectNoSidewaysPageScroll(page);

    // the disabled button cannot trigger anything, and nothing in the database was removed
    await del.click({ force: true });
    expect(mutating).toEqual([]);
    const intact = await dbPool.query("select count(*)::int as n from public.applicant_archives where applicant_id = $1", [firstId]);
    expect(intact.rows[0].n).toBe(1);
    await expect(page.getByRole("button", { name: /lösch/i })).toHaveCount(1); // only the disabled one
    await expect(row.getByRole("button", { name: /wiederherstellen/ })).toBeVisible();

    // a legal hold appears: gone from Löschprüfung at once (live), still in Aufbewahrung; the other one remains
    await dbPool.query("insert into public.applicant_retention_holds (applicant_id, reason) values ($1, 'Rechtsstreit')", [firstId]);
    await page.goto(`/lohn/archive?search=${marker}&view=deletion_review`);
    await expect(page.getByTestId("archive-box-deletion_review-count")).toHaveText("1");
    await expect(page.getByTestId("legacy-retention-notice")).toContainText("1 Person");
    await expect(page.getByText(`${marker}A Pruefung`)).toHaveCount(0);
    await expect(page.getByRole("row", { name: new RegExp(`${marker}B Zweite`) })).toBeVisible();
    await expect(count).toHaveText("Keine Person ausgewählt");
  });

  test("empty Aufbewahrung and Löschprüfung views explain themselves and keep the filters", async ({ page }) => {
    await loginLohn(page);
    await page.goto(`/lohn/archive?view=retention&search=${randomUUID()}`);
    await expect(page.getByText("Keine Ergebnisse")).toBeVisible();
    await expect(page.getByTestId("archive-box-retention")).toHaveCount(0);
    await page.goto(`/lohn/archive?view=deletion_review&search=${randomUUID()}`);
    await expect(page.getByText("Keine Ergebnisse")).toBeVisible();
    await expect(page.getByTestId("archive-box-deletion_review-count")).toHaveText("0");
    await expect(page.getByRole("note")).toContainText("keine Freigabe zur Löschung");
    await expect(page.getByTestId("bulk-action-delete")).toHaveCount(0); // no table, no selection bar
    await expectNoSidewaysPageScroll(page);
  });
});
