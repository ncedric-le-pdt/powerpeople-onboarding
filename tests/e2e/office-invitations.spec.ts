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
  test("E-Mail korrigieren: an imported applicant's wrong address is corrected explicitly, audited, and nothing is sent", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const resourceId = `e2e-einl-${randomUUID().slice(0, 8)}-edit`;
    const wrongEmail = `einladungen-falsch-${randomUUID()}@example.invalid`;
    const rightEmail = `einladungen-richtig-${randomUUID()}@example.invalid`;

    // Imported applicant with a pending invitation, through the real RPCs.
    const discovered = (await serviceClient.rpc("zvoove_inbound_discover_candidate_unleased", { p_zvoove_resource_id: resourceId }))
      .data as { id: string }[];
    const inboundId = discovered[0].id;
    seededIds.push(inboundId);
    const claim = (await serviceClient.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId })).data as { claim_token: string }[];
    const imported = (
      await serviceClient.rpc("zvoove_inbound_import_candidate", {
        p_inbound_candidate_id: inboundId,
        p_claim_token: claim[0].claim_token,
        p_personalnummer: resourceId,
        p_zvoove_resource_id: resourceId,
        p_zvoove_office_id: MANNHEIM_OFFICE_ID,
        p_first_name: "Eva",
        p_last_name: "Korrektur",
        p_email: wrongEmail,
        p_phone: null,
        p_resume_token_hash: randomUUID().replace(/-/g, "").padEnd(64, "0"),
        p_personalnummer_source: "candidate_id",
      })
    ).data as { applicant_id: string }[];
    const applicantId = imported[0].applicant_id;
    tracker.track(applicantId);
    await serviceClient.rpc("zvoove_invitation_reconcile");

    await loginOffice(page);
    await page.goto(`/office/invitations?q=${encodeURIComponent(resourceId)}`);
    await expect(page.getByText(wrongEmail)).toBeVisible();

    // Clicking the address itself does not open anything.
    await page.getByText(wrongEmail).click();
    await expect(page.getByLabel("Neue E-Mail-Adresse")).toHaveCount(0);

    await page.getByRole("button", { name: "E-Mail korrigieren" }).click();
    await expect(page.getByText("Aktuelle E-Mail-Adresse:", { exact: false })).toContainText(wrongEmail);
    await page.getByLabel("Neue E-Mail-Adresse").fill(rightEmail);
    await page.getByRole("button", { name: "Korrektur speichern" }).click();

    await expect(page.getByRole("status").filter({ hasText: "E-Mail-Adresse korrigiert" })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(rightEmail)).toBeVisible();
    await expect(page.getByRole("button", { name: "Einladung senden" })).toBeVisible();

    const { rows: applicantRows } = await dbPool.query<{ email: string }>("select email from public.applicants where id = $1", [applicantId]);
    expect(applicantRows[0].email).toBe(rightEmail);
    const { rows: audit } = await dbPool.query(
      "select correction_kind, previous_email, email from public.zvoove_inbound_email_corrections where zvoove_inbound_candidate_id = $1",
      [inboundId],
    );
    expect(audit).toEqual([{ correction_kind: "applicant_email", previous_email: wrongEmail, email: rightEmail }]);
    const { rows: attempts } = await dbPool.query(
      `select count(*)::int as n from public.applicant_invitation_attempts x
       join public.applicant_invitations ai on ai.id = x.invitation_id where ai.zvoove_inbound_candidate_id = $1`,
      [inboundId],
    );
    expect(attempts[0].n).toBe(0);
  });
});
