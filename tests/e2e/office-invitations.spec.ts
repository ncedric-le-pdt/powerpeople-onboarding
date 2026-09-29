import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import type { Pool } from "pg";
import { test, expect } from "../helpers/e2e/fixtures";

// Office "Einladungen" (Ticket P1-C). Rows are seeded directly in the
// state the Zvoove pipeline leaves them in. The E2E web server runs
// without ZVOOVE_API_KEY/RESEND_API_KEY (see playwright.config.ts), so
// the email-correction path below reaches the real Server Action and
// the real import pipeline, which stops at configuration_error before
// any network call — no Zvoove request and no email is ever sent.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;
const MANNHEIM_OFFICE_ID = 100;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

async function seedInbound(dbPool: Pool, resourceId: string, status: string): Promise<string> {
  const { rows } = await dbPool.query<{ id: string }>(
    `insert into public.zvoove_inbound_candidates (zvoove_resource_id, zvoove_office_id, status, last_error_code, attempt_count, last_attempted_at)
     values ($1, $2, $3, $3, 1, now()) returning id`,
    [resourceId, MANNHEIM_OFFICE_ID, status],
  );
  return rows[0].id;
}

test.describe("Office Einladungen", () => {
  const seededIds: string[] = [];

  test.afterEach(async ({ dbPool }) => {
    if (seededIds.length > 0) {
      await dbPool.query("delete from public.zvoove_inbound_candidates where id = any($1::uuid[])", [seededIds]);
      seededIds.length = 0;
    }
  });

  test("lists blocked candidates with understandable statuses, and search/status filters narrow the list", async ({ page, dbPool }) => {
    const prefix = `e2e-einl-${randomUUID().slice(0, 8)}-`;
    seededIds.push(await seedInbound(dbPool, `${prefix}missing`, "email_missing"));
    seededIds.push(await seedInbound(dbPool, `${prefix}conflict`, "identity_conflict"));

    await loginOffice(page);
    await page.goto(`/office/invitations?q=${encodeURIComponent(prefix)}`);

    await expect(page.getByRole("heading", { name: "Einladungen" })).toBeVisible();
    await expect(page.getByText(`zvoove-ID ${prefix}missing`)).toBeVisible();
    await expect(page.getByText("E-Mail-Adresse fehlt", { exact: true })).toBeVisible();
    await expect(page.getByText(`zvoove-ID ${prefix}conflict`)).toBeVisible();
    await expect(page.getByText("Bereits vorhanden (Konflikt)")).toBeVisible();
    await expect(page.getByText("2 Ergebnisse")).toBeVisible();
    // No resend/merge control anywhere; the only action is the email form for email_missing.
    await expect(page.getByRole("button", { name: "E-Mail-Adresse eintragen" })).toHaveCount(1);

    await page.getByRole("searchbox", { name: "Suche" }).fill(`${prefix}conflict`);
    await page.getByRole("button", { name: "Suchen" }).click();
    await expect(page).toHaveURL(/q=.*conflict/);
    await expect(page.getByText(`zvoove-ID ${prefix}missing`)).toHaveCount(0);
    await expect(page.getByText(`zvoove-ID ${prefix}conflict`)).toBeVisible();

    await page.getByLabel("Status", { exact: true }).selectOption("sent");
    await expect(page).toHaveURL(/category=sent/);
    await expect(page.getByText("Keine Treffer")).toBeVisible();
  });

  test("email_missing: an invalid email is refused, a valid one is saved without sending anything", async ({ page, dbPool }) => {
    const resourceId = `e2e-einl-${randomUUID().slice(0, 8)}-fix`;
    const inboundId = await seedInbound(dbPool, resourceId, "email_missing");
    seededIds.push(inboundId);
    const correctedEmail = `einladungen-e2e-${randomUUID()}@example.invalid`;

    await loginOffice(page);
    await page.goto(`/office/invitations?q=${encodeURIComponent(resourceId)}`);

    await page.getByRole("button", { name: "E-Mail-Adresse eintragen" }).click();
    const input = page.getByLabel(`E-Mail-Adresse für Kandidat ${resourceId}`);
    await input.fill("not-an-email");
    await page.getByRole("button", { name: "Speichern und importieren" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "gültige E-Mail-Adresse" })).toBeVisible();

    const { rows: before } = await dbPool.query(
      "select 1 from public.zvoove_inbound_email_corrections where zvoove_inbound_candidate_id = $1",
      [inboundId],
    );
    expect(before).toHaveLength(0);

    await input.fill(correctedEmail);
    await page.getByRole("button", { name: "Speichern und importieren" }).click();
    await expect(page.getByRole("status").filter({ hasText: "E-Mail-Adresse gespeichert" })).toBeVisible({ timeout: 15_000 });

    const { rows: after } = await dbPool.query<{ email: string }>(
      "select email from public.zvoove_inbound_email_corrections where zvoove_inbound_candidate_id = $1",
      [inboundId],
    );
    expect(after).toEqual([{ email: correctedEmail }]);
    // Without Zvoove configuration the import stops before any network
    // call; no applicant and no invitation exist.
    const { rows: inbound } = await dbPool.query<{ applicant_id: string | null }>(
      "select applicant_id from public.zvoove_inbound_candidates where id = $1",
      [inboundId],
    );
    expect(inbound[0].applicant_id).toBeNull();
  });
});
