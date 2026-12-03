import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, saveValidPersonalData } from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";

// "Nicht angetreten" / "Manuell erledigt" are directly selectable in the Bewerberstatus filter, findable by name
// (list search and search suggestions), reachable from the dashboard, and an archived applicant never comes back
// through them. The shared Office account belongs to Mannheim; applicants carry a unique last name.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Bewerber: operational outcome status filter", () => {
  test.describe.configure({ mode: "serial" });

  async function concluded(
    serviceClient: Parameters<typeof createSyntheticApplicant>[0],
    dbPool: import("pg").Pool,
    tracker: import("../helpers/test-data").TestApplicantTracker,
    kind: "nicht_angetreten" | "manuell_erledigt" | "mark",
  ) {
    const lastName = `Outc${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const { applicantId } = await createSyntheticApplicant(serviceClient);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicantId, { firstName: "Abgeschlossen", lastName, nationality: "Deutschland", branch: "Mannheim" }));
    await dbPool.query("update public.applicants set status = $2 where id = $1", [applicantId, kind === "mark" ? "in_progress" : "submitted"]);
    if (kind === "mark") await dbPool.query("insert into public.applicant_onboarding_suppressions (applicant_id) values ($1)", [applicantId]);
    else await dbPool.query("insert into public.applicant_operational_outcomes (applicant_id, outcome) values ($1, $2)", [applicantId, kind]);
    return { applicantId, lastName };
  }

  test("both outcomes are selectable, show the right applicants, are searchable by name and are not in the default list", async ({
    page, serviceClient, dbPool, tracker,
  }) => {
    const na = await concluded(serviceClient, dbPool, tracker, "nicht_angetreten");
    const me = await concluded(serviceClient, dbPool, tracker, "manuell_erledigt");
    const mark = await concluded(serviceClient, dbPool, tracker, "mark");
    await loginOffice(page);

    await page.goto("/office/applicants");
    await expect(page.getByLabel("Bewerberstatus").locator("option", { hasText: "Nicht angetreten" })).toHaveCount(1);
    await expect(page.getByLabel("Bewerberstatus").locator("option", { hasText: "Manuell erledigt" })).toHaveCount(1);
    // concluded applicants are not active work
    await page.getByLabel("Suche", { exact: true }).fill(na.lastName);
    await page.getByRole("button", { name: "Suchen" }).click();
    await expect(page.getByText(na.lastName)).toHaveCount(0);

    await page.getByLabel("Bewerberstatus").selectOption({ label: "Nicht angetreten" });
    await expect(page).toHaveURL(/status=nicht_angetreten/);
    await page.getByLabel("Suche", { exact: true }).fill(na.lastName);
    await page.getByRole("button", { name: "Suchen" }).click();
    await expect(page.getByText(na.lastName).first()).toBeVisible();

    await page.goto("/office/applicants?status=nicht_angetreten");
    await expect(page.getByText(na.lastName).first()).toBeVisible();
    await expect(page.getByText(mark.lastName).first()).toBeVisible(); // the older pre-submission "Nicht angetreten" is part of the same filter
    await expect(page.getByText(me.lastName)).toHaveCount(0);

    await page.goto("/office/applicants?status=manuell_erledigt");
    await expect(page.getByText(me.lastName).first()).toBeVisible();
    await expect(page.getByText(na.lastName)).toHaveCount(0);
    await expect(page.getByLabel("Bewerberstatus")).toHaveValue("manuell_erledigt");
  });

  test("the search suggestions find a concluded applicant and open its detail page; the dashboard links to both filters", async ({
    page, serviceClient, dbPool, tracker,
  }) => {
    const me = await concluded(serviceClient, dbPool, tracker, "manuell_erledigt");
    await loginOffice(page);
    await expect(page.getByTestId("dashboard-closed-links").getByRole("link", { name: "Nicht angetreten" })).toHaveAttribute("href", "/office/applicants?status=nicht_angetreten");
    await expect(page.getByTestId("dashboard-closed-links").getByRole("link", { name: "Manuell erledigt" })).toHaveAttribute("href", "/office/applicants?status=manuell_erledigt");

    await page.goto("/office/applicants");
    await page.getByLabel("Suche", { exact: true }).fill(me.lastName);
    const suggestion = page.getByRole("option").filter({ hasText: me.lastName });
    await expect(suggestion).toBeVisible({ timeout: 10_000 });
    await expect(suggestion.getByTestId("suggestion-outcome")).toHaveText("Manuell erledigt");
    await suggestion.click();
    await expect(page).toHaveURL(new RegExp(`/office/applicants/${me.applicantId}`));
  });

  test("an archived applicant is in no Bewerber view, whatever outcome filter is selected", async ({ page, serviceClient, dbPool, tracker }) => {
    const na = await concluded(serviceClient, dbPool, tracker, "nicht_angetreten");
    await dbPool.query("insert into public.applicant_archives (applicant_id, source) values ($1, 'manual')", [na.applicantId]);
    await loginOffice(page);
    for (const url of ["/office/applicants", "/office/applicants?status=nicht_angetreten", "/office/applicants?ansicht=verlauf"]) {
      await page.goto(`${url}${url.includes("?") ? "&" : "?"}search=${na.lastName}`);
      await expect(page.getByText(na.lastName)).toHaveCount(0);
    }
  });
});
