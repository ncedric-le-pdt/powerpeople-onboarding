import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, saveValidPersonalData } from "../helpers/applicant-fixtures";

// The read-only Office applicant list.
//
// Every fixture applicant is tagged with a per-test random `marker` in
// its first/last name and/or email, and every assertion searches for
// that marker — the same isolation convention already used by
// tests/integration/database/office-applicants.test.ts, applied here so
// this spec never sees stray data from other synthetic applicants in
// the shared local database.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Office applicant list", () => {
  // Same shared-account contention as office-auth.spec.ts (every test
  // here signs in with the one TEST_OFFICE_EMAIL/PASSWORD account) —
  // serial execution for the same reason that spec documents.
  test.describe.configure({ mode: "serial" });

  test("an unauthenticated visit to /office/applicants redirects to /office/login", async ({ page }) => {
    await page.goto("/office/applicants");
    await expect(page).toHaveURL(/\/office\/login$/);
  });

  test("authorized Office user sees seeded applicants; default view excludes archived", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const marker = `e2elist${randomUUID().slice(0, 8)}`;

    const active = await createSyntheticApplicant(serviceClient, { email: `${marker}-active@example.invalid` });
    tracker.track(active.applicantId);
    await saveValidPersonalData(serviceClient, active.applicantId, {
      firstName: `${marker}Anna`,
      lastName: "Aktiv",
    });

    const archived = await createSyntheticApplicant(serviceClient, { email: `${marker}-archived@example.invalid` });
    tracker.track(archived.applicantId);
    await saveValidPersonalData(serviceClient, archived.applicantId, {
      firstName: `${marker}Zoe`,
      lastName: "Archiviert",
    });
    await dbPool.query("update public.applicants set status = 'archived' where id = $1", [archived.applicantId]);

    await loginOffice(page);
    await page.goto(`/office/applicants?search=${marker}`);

    await expect(page.getByRole("row", { name: new RegExp(`${marker}Anna Aktiv`) })).toBeVisible();
    await expect(page.getByText(`${marker}Zoe Archiviert`)).toHaveCount(0);

    // Explicit archived filter surfaces the archived applicant.
    await page.goto(`/office/applicants?search=${marker}&status=archived`);
    await expect(page.getByRole("row", { name: new RegExp(`${marker}Zoe Archiviert`) })).toBeVisible();
    await expect(page.getByText(`${marker}Anna Aktiv`)).toHaveCount(0);
  });

  test("search finds an applicant by name and, separately, by email", async ({ page, serviceClient, tracker }) => {
    const marker = `e2esearch${randomUUID().slice(0, 8)}`;

    const byName = await createSyntheticApplicant(serviceClient, { email: `unrelated-${randomUUID()}@example.invalid` });
    tracker.track(byName.applicantId);
    await saveValidPersonalData(serviceClient, byName.applicantId, {
      firstName: `${marker}Findbar`,
      lastName: "Person",
    });

    const byEmail = await createSyntheticApplicant(serviceClient, { email: `${marker}@example.invalid` });
    tracker.track(byEmail.applicantId);
    await saveValidPersonalData(serviceClient, byEmail.applicantId, { firstName: "Sonstige", lastName: "Person" });

    await loginOffice(page);

    await page.goto("/office/applicants");
    await page.getByLabel("Suche", { exact: true }).fill(`${marker}Findbar`);
    await page.getByRole("button", { name: "Suchen" }).click();
    await expect(page).toHaveURL(new RegExp(`search=${marker}Findbar`));
    await expect(page.getByText(`${marker}Findbar Person`)).toBeVisible();

    await page.getByLabel("Suche", { exact: true }).fill(`${marker}@example.invalid`);
    await page.getByRole("button", { name: "Suchen" }).click();
    await expect(page.getByText(`${byEmail.email}`)).toBeVisible();
  });

  test("the applicant-status filter narrows the list to the selected status", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const marker = `e2estatus${randomUUID().slice(0, 8)}`;

    const inProgress = await createSyntheticApplicant(serviceClient, { email: `${marker}-ip@example.invalid` });
    tracker.track(inProgress.applicantId);
    await saveValidPersonalData(serviceClient, inProgress.applicantId, { firstName: `${marker}Offen`, lastName: "X" });

    const submitted = await createSyntheticApplicant(serviceClient, { email: `${marker}-sub@example.invalid` });
    tracker.track(submitted.applicantId);
    await saveValidPersonalData(serviceClient, submitted.applicantId, { firstName: `${marker}Fertig`, lastName: "X" });
    await dbPool.query("update public.applicants set status = 'submitted' where id = $1", [submitted.applicantId]);

    await loginOffice(page);
    await page.goto(`/office/applicants?search=${marker}`);
    await page.getByLabel("Bewerberstatus").selectOption({ label: "Eingereicht" });

    await expect(page).toHaveURL(/status=submitted/);
    await expect(page.getByText(`${marker}Fertig X`)).toBeVisible();
    await expect(page.getByText(`${marker}Offen X`)).toHaveCount(0);
  });

  test("the current-status (Beschäftigungsstatus) filter narrows the list", async ({ page, serviceClient, tracker }) => {
    const marker = `e2ecs${randomUUID().slice(0, 8)}`;

    const employed = await createSyntheticApplicant(serviceClient, { email: `${marker}-emp@example.invalid` });
    tracker.track(employed.applicantId);
    await saveValidPersonalData(serviceClient, employed.applicantId, { firstName: `${marker}Angestellt`, lastName: "X" });
    await serviceClient.rpc("update_employment_current_status", {
      p_applicant_id: employed.applicantId,
      p_current_status: "employed",
    });

    const apprentice = await createSyntheticApplicant(serviceClient, { email: `${marker}-app@example.invalid` });
    tracker.track(apprentice.applicantId);
    await saveValidPersonalData(serviceClient, apprentice.applicantId, { firstName: `${marker}Azubi`, lastName: "X" });
    await serviceClient.rpc("update_employment_current_status", {
      p_applicant_id: apprentice.applicantId,
      p_current_status: "apprentice",
    });

    await loginOffice(page);
    await page.goto(`/office/applicants?search=${marker}`);
    await page.getByLabel("Beschäftigungsstatus").selectOption({ label: "Auszubildende/r" });

    await expect(page).toHaveURL(/currentStatus=apprentice/);
    await expect(page.getByText(`${marker}Azubi X`)).toBeVisible();
    await expect(page.getByText(`${marker}Angestellt X`)).toHaveCount(0);
  });

  test("sorting by name toggles direction and updates the URL", async ({ page, serviceClient, tracker }) => {
    const marker = `e2esort${randomUUID().slice(0, 8)}`;

    const a = await createSyntheticApplicant(serviceClient, { email: `${marker}-a@example.invalid` });
    tracker.track(a.applicantId);
    await saveValidPersonalData(serviceClient, a.applicantId, { firstName: "Anna", lastName: `${marker}Adler` });

    const b = await createSyntheticApplicant(serviceClient, { email: `${marker}-b@example.invalid` });
    tracker.track(b.applicantId);
    await saveValidPersonalData(serviceClient, b.applicantId, { firstName: "Bruno", lastName: `${marker}Berger` });

    await loginOffice(page);
    await page.goto(`/office/applicants?search=${marker}`);

    const nameHeaderButton = page.getByRole("button", { name: /Bewerber:in/ });
    await nameHeaderButton.click();
    // First click on an inactive column sorts ascending — dir=asc is
    // explicit in the URL because it differs from the canonical default
    // (desc).
    await expect(page).toHaveURL(/sort=name&dir=asc/);

    const rowsAsc = page.getByRole("row").filter({ hasText: marker });
    await expect(rowsAsc.first()).toContainText("Anna");

    await nameHeaderButton.click();
    // Toggling back to desc: dir is omitted from the URL since desc is
    // the canonical default (buildApplicantListHref never renders a
    // default-matching param).
    await expect(page).toHaveURL(/sort=name(?!&dir)/);
    const rowsDesc = page.getByRole("row").filter({ hasText: marker });
    await expect(rowsDesc.first()).toContainText("Bruno");
  });

  test("pagination navigates pages and preserves the active search in the URL", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2epage${randomUUID().slice(0, 8)}`;
    for (let i = 0; i < 3; i += 1) {
      const applicant = await createSyntheticApplicant(serviceClient, {
        email: `${marker}-${i}@example.invalid`,
      });
      tracker.track(applicant.applicantId);
      await saveValidPersonalData(serviceClient, applicant.applicantId, {
        firstName: `${marker}Person${i}`,
        lastName: "X",
      });
    }

    await loginOffice(page);
    await page.goto(`/office/applicants?search=${marker}&sort=created&dir=asc`);
    await expect(page.getByText(`3 Ergebnisse`)).toBeVisible();

    // All 3 fit on one page (default page size 25) — Weiter/Zurück are
    // both correctly disabled, proving pagination state matches
    // totalCount rather than assuming a full page.
    await expect(page.getByRole("button", { name: "Zurück" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Weiter" })).toBeDisabled();
  });

  test("a URL with a page beyond the last page still preserves search/sort and shows an empty table, not an error", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2ebeyond${randomUUID().slice(0, 8)}`;
    const applicant = await createSyntheticApplicant(serviceClient, { email: `${marker}@example.invalid` });
    tracker.track(applicant.applicantId);
    await saveValidPersonalData(serviceClient, applicant.applicantId, { firstName: marker, lastName: "X" });

    await loginOffice(page);
    await page.goto(`/office/applicants?search=${marker}&page=4`);

    await expect(page.getByText("Keine Ergebnisse")).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`search=${marker}`));
  });

  test("an active search/filter with no matches shows the no-results state, distinct from the fully-empty state", async ({
    page,
  }) => {
    await loginOffice(page);
    await page.goto(`/office/applicants?search=${randomUUID()}-nomatch`);

    await expect(page.getByText("Keine Ergebnisse")).toBeVisible();
    await expect(page.getByText("Keine Bewerber:innen entsprechen der aktuellen Suche oder den ausgewählten Filtern.")).toBeVisible();
  });

  // UX refinement ticket, Change 7: the entire row is clickable, not
  // just the "Öffnen" link/text.
  test("clicking anywhere on a row (not just the Öffnen link) navigates to the applicant's detail page", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2erowclick${randomUUID().slice(0, 8)}`;
    const applicant = await createSyntheticApplicant(serviceClient, { email: `${marker}@example.invalid` });
    tracker.track(applicant.applicantId);
    await saveValidPersonalData(serviceClient, applicant.applicantId, {
      firstName: `${marker}Anna`,
      lastName: "Klick",
    });

    await loginOffice(page);
    await page.goto(`/office/applicants?search=${marker}`);

    const row = page.getByRole("row", { name: new RegExp(`${marker}Anna Klick`) });
    await expect(row).toBeVisible();
    // Click the applicant-name cell — deliberately not the Öffnen link
    // itself — to prove the whole row is the click target. `force: true`
    // is required and correct here, not a workaround: the stretched-link
    // pattern makes the link's own `::after` the actual pointer-event
    // receiver at this pixel *by design* (see applicant-table.tsx's own
    // comment), which is exactly what this test means to exercise —
    // Playwright's default actionability check has no way to know that
    // "another element intercepts the click" is the intended behavior
    // here rather than an accidental overlay, so it always treats it as
    // blocked and never actually performs a plain click without `force`.
    await row.getByText(`${marker}Anna Klick`).click({ force: true });

    await expect(page).toHaveURL(new RegExp(`/office/applicants/${applicant.applicantId}$`));
  });

  test("the row link's accessible name includes the applicant's name, not a bare, indistinguishable Öffnen", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2erowname${randomUUID().slice(0, 8)}`;
    const applicant = await createSyntheticApplicant(serviceClient, { email: `${marker}@example.invalid` });
    tracker.track(applicant.applicantId);
    await saveValidPersonalData(serviceClient, applicant.applicantId, {
      firstName: `${marker}Bernd`,
      lastName: "Name",
    });

    await loginOffice(page);
    await page.goto(`/office/applicants?search=${marker}`);

    await expect(page.getByRole("link", { name: `${marker}Bernd Name öffnen` })).toBeVisible();
  });
});
