import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, completeEuApplicantProfile, saveValidPersonalData } from "../helpers/applicant-fixtures";

// Name search on Aktualisierung / Kommunikationsverlauf / Exportverlauf (one shared search form), archived
// applicants staying visible in the Aktualisierung queue, and the Nicht angetreten / Manuell erledigt actions
// on the dashboard rows.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

async function expectNoSidewaysPageScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
}

test.describe("Office search and dashboard actions", () => {
  test.describe.configure({ mode: "serial" });

  test("an archived applicant with a missing document is found by name in Aktualisierung, labelled with its location", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const marker = `e2esrch${randomUUID().slice(0, 8)}`;
    const { applicantId } = await createSyntheticApplicant(serviceClient, { email: `${marker}@example.invalid` });
    tracker.track(applicantId);
    await saveValidPersonalData(serviceClient, applicantId, { firstName: `Jürgen${marker}`, lastName: "Müller" });
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() - interval '2 hours' where id = $1", [applicantId]);
    await dbPool.query("update public.applicant_profiles set is_eu_citizen = true, current_status = null where applicant_id = $1", [applicantId]);
    await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });
    await dbPool.query("select public.internal_archive_applicant($1, 'manual', null, 'E2E')", [applicantId]);
    await dbPool.query("update public.applicant_archives set inactive_since = now() - interval '20 days' where applicant_id = $1", [applicantId]);

    await loginOffice(page);
    await page.goto("/office/updates");
    const search = page.getByRole("combobox");
    await search.fill(`mueller jürgen${marker}`);
    // find-in-table: the first match is selected, highlighted and its row marked; the table keeps its other rows
    await expect(page.getByTestId("find-counter")).toHaveText("1 / 1");
    const row = page.locator(`[data-record-id="${applicantId}"]`);
    await expect(row).toHaveAttribute("data-find-active", "true");
    await expect(row.getByTestId("find-highlight").first()).toBeVisible();
    await expect(row.getByTestId("lifecycle-badge")).toHaveText("Archiv");
    await expect(row).toBeInViewport();
    await expect(page.getByRole("option")).toHaveCount(1);

    // no hit: its own message
    await search.fill(randomUUID());
    await expect(page.getByTestId("find-empty")).toBeVisible();

    // clearing restores the plain table
    await page.getByRole("button", { name: "Suche leeren" }).click();
    await expect(row).not.toHaveAttribute("data-find-active", "true");
    await search.fill(`jürgen${marker}`);
    await expect(page.getByTestId("find-counter")).toHaveText("1 / 1");
    await row.getByRole("link", { name: new RegExp(`Jürgen${marker} Müller`) }).click();
    await expect(page).toHaveURL(new RegExp(`/office/applicants/${applicantId}`));
    await expect(page.getByTestId("lifecycle-location")).toHaveText("Archiv");
  });

  test("Kommunikationsverlauf and Exportverlauf use the same find box and report no hits clearly", async ({ page }) => {
    await loginOffice(page);
    for (const path of ["/office/communication-history", "/office/export-history"]) {
      await page.goto(path);
      await expect(page.getByRole("search")).toBeVisible();
      await page.getByRole("combobox").fill(randomUUID().slice(0, 12));
      await expect(page.getByTestId("find-empty")).toBeVisible();
      await expect(page.getByRole("button", { name: "Nächster Treffer" })).toBeDisabled();
    }
  });

  test("dashboard rows offer the actions next to the name, act on that row only, and update the list", async ({ page, serviceClient, dbPool, tracker }) => {
    const marker = `e2eact${randomUUID().slice(0, 8)}`;
    const ids: string[] = [];
    for (const name of ["Erste", "Zweite"]) {
      const { applicantId } = await createSyntheticApplicant(serviceClient, { email: `${marker}-${name}@example.invalid` });
      tracker.track(applicantId);
      await completeEuApplicantProfile(serviceClient, applicantId, { employmentV2: true });
      await saveValidPersonalData(serviceClient, applicantId, { firstName: `${marker}${name}`, lastName: "Aktion" });
      const { error } = await serviceClient.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: false,
        p_privacy_notice_version: "v1",
      });
      expect(error).toBeNull();
      ids.push(applicantId);
    }
    expect(ids).toHaveLength(2);

    await loginOffice(page);
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto("/office");
    const rowOf = (name: string) => page.getByTestId("dashboard-row").filter({ hasText: `${marker}${name}` });
    const first = rowOf("Erste");
    await expect(first).toBeVisible();
    await expect(first.getByRole("button", { name: /Nicht angetreten/ })).toBeVisible();
    await expect(first.getByRole("button", { name: /Manuell erledigt/ })).toBeHidden(); // not applicable: no import, never exported by hand
    await expectNoSidewaysPageScroll(page);

    await page.setViewportSize({ width: 1280, height: 800 });
    await first.getByRole("button", { name: /Nicht angetreten/ }).click();
    await expect(page.getByRole("dialog")).toBeVisible(); // confirmation first
    await page.getByRole("dialog").getByRole("button", { name: "Bestätigen" }).click();
    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(rowOf("Erste")).toHaveCount(0);
    await expect(rowOf("Zweite")).toBeVisible();
    const stored = await dbPool.query("select applicant_id, outcome from public.applicant_operational_outcomes where applicant_id = any($1::uuid[])", [ids]);
    expect(stored.rows).toEqual([{ applicant_id: ids[0], outcome: "nicht_angetreten" }]);
  });
});
