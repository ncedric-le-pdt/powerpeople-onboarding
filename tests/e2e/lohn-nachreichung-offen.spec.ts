import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, saveValidPersonalData } from "../helpers/applicant-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../helpers/lohn-fixtures";

// Lohn "Nachreichung offen": the renamed dashboard card, sidebar entry and page; the two separate tables; the
// manual actions "Nicht erforderlich" / "Erledigt" with confirmation and a mandatory reason; and the applicant leaving
// the table (and becoming eligible for Erledigt) once nothing is outstanding. Scoped by a unique search marker.

const LOHN_PASSWORD = "Lohn-E2E-Password-1!";
const lohnEmail = generateSyntheticLohnEmail();

async function loginLohn(page: Page): Promise<void> {
  await page.goto("/lohn/login");
  await page.getByLabel("E-Mail-Adresse").fill(lohnEmail);
  await page.getByLabel("Passwort").fill(LOHN_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/lohn$/, { timeout: 15_000 });
}

test.describe("Lohn Nachreichung offen", () => {
  test.describe.configure({ mode: "serial" });

  let lohnUserId: string;

  test.beforeAll(async ({ serviceClient }) => {
    lohnUserId = (await ensureTestLohnUser(serviceClient, { email: lohnEmail, password: LOHN_PASSWORD, fullName: "Lena Lohn" })).userId;
  });

  test.afterAll(async ({ serviceClient }) => {
    await deleteTestLohnUser(serviceClient, lohnEmail);
  });

  test("renamed entries, two separate tables, Nicht erforderlich with a reason moves the applicant out and into Erledigt", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const marker = `e2enr${randomUUID().slice(0, 8)}`;
    const applicant = await createSyntheticApplicant(serviceClient, { email: `${marker}-a@example.invalid` });
    tracker.track(applicant.applicantId);
    await saveValidPersonalData(serviceClient, applicant.applicantId, { firstName: `${marker}Anna`, lastName: "Nachreichung" });
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() - interval '3 days' where id = $1", [applicant.applicantId]);
    await dbPool.query("update public.applicant_profiles set is_eu_citizen = true, current_status = null where applicant_id = $1", [applicant.applicantId]);
    await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicant.applicantId });
    await dbPool.query(
      `insert into public.applicant_office_workflow (applicant_id, status) values ($1, 'exported')
       on conflict (applicant_id) do update set status = 'exported'`,
      [applicant.applicantId],
    );
    await dbPool.query(
      "insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, scope, resolved_at) values ($1, $2, 'success', 'full', now())",
      [applicant.applicantId, `pn-${marker}`],
    );
    await dbPool.query("insert into public.lohn_review_completions (applicant_id, completed_by, branch) values ($1, $2, 'Mannheim')", [applicant.applicantId, lohnUserId]);

    await loginLohn(page);
    // renamed card and sidebar entry; the old names are gone
    await expect(page.getByRole("link", { name: /Nachreichung offen/ }).first()).toBeVisible();
    await expect(page.getByRole("link", { name: /Aktualisiert/ })).toHaveCount(0);
    await expect(page.getByTestId("archive-box-retention")).toHaveCount(0);

    await page.goto(`/lohn/recent?search=${marker}`);
    await expect(page).toHaveTitle(/Nachreichung offen/);
    await expect(page.getByRole("heading", { level: 1, name: "Nachreichung offen" })).toBeVisible();
    const uploaded = page.getByTestId("nachreichung-hochgeladen");
    const open = page.getByTestId("nachreichung-offen");
    await expect(uploaded.getByRole("heading", { name: "Hochgeladen" })).toBeVisible();
    await expect(open.getByRole("heading", { name: "Noch nicht hochgeladen" })).toBeVisible();
    await expect(uploaded.getByText(/Keine Treffer|Keine hochgeladenen/)).toBeVisible(); // useful empty state
    await expect(page.getByTestId("nachreichung-offen-count")).toContainText("1 offener Punkt · 1 Bewerber:in");

    const row = open.getByTestId("outstanding-row");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(`${marker}Anna Nachreichung`);
    await expect(row).toContainText("Infektionsschutzbelehrung");
    await expect(row).toContainText("Fehlt");
    await expect(row.getByRole("link", { name: new RegExp(`${marker}Anna`) })).toHaveAttribute("href", `/lohn/applicants/${applicant.applicantId}`);

    // the page itself never scrolls sideways (the table scrolls inside its own container)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);

    // confirmation with a mandatory reason
    await row.getByRole("button", { name: /Nicht erforderlich/ }).click();
    const confirmation = page.getByTestId("lohn-requirement-confirmation");
    await expect(confirmation).toContainText("Es wird nichts hochgeladen");
    const save = confirmation.getByRole("button", { name: "Als nicht erforderlich speichern" });
    await expect(save).toBeDisabled();
    await confirmation.getByLabel(/Grund/).fill("Für diese Stelle nicht nötig");
    await save.click();

    // the applicant leaves the table; the audit row exists with actor, role and reason
    await expect(page.getByTestId("outstanding-row")).toHaveCount(0);
    await expect(page.getByTestId("nachreichung-offen-count")).toContainText("0 offene Punkte");
    const waiver = await dbPool.query(
      "select actor_role, actor_name, reason, branch from public.applicant_document_requirement_waivers where applicant_id = $1",
      [applicant.applicantId],
    );
    expect(waiver.rows).toEqual([{ actor_role: "lohn", actor_name: "Lena Lohn", reason: "Für diese Stelle nicht nötig", branch: "Mannheim" }]);

    // nothing outstanding any more: eligible for (and listed in) Erledigt
    await page.goto(`/lohn/completed?search=${marker}`);
    await expect(page.getByText(`${marker}Anna Nachreichung`)).toBeVisible();
  });
});
