import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import type { Pool } from "pg";
import { test, expect } from "../helpers/e2e/fixtures";
import { insertPipelineReadyInboundRow } from "../helpers/zvoove-inbound-fixtures";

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
    const inboundId = await insertPipelineReadyInboundRow(dbPool, resourceId);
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

    // Clicking the address itself does not open anything. Click the text at the cell's top-left,
    // where the address is rendered: the default centre of the (row-height-stretched) cell can
    // land on the "E-Mail korrigieren" button below it depending on how tall the row is.
    await page.getByText(wrongEmail).click({ position: { x: 8, y: 8 } });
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

  test("staged candidates: the list explains why they wait, Nicht erforderlich dismisses after a confirmation, and nothing is imported or sent", async ({
    page,
    dbPool,
  }) => {
    const resourceId = `e2e-einl-${randomUUID().slice(0, 8)}-stg`;
    const { rows } = await dbPool.query<{ id: string }>(
      `insert into public.zvoove_inbound_candidates (zvoove_resource_id, zvoove_office_id, status, staged_reason, staged_at, zvoove_entry_date, discovery_source, discovery_continuity)
       values ($1, $2, 'awaiting_release', 'continuity_gap', now(), '2026-10-06', 'candidate_list', 'gap') returning id`,
      [resourceId, MANNHEIM_OFFICE_ID],
    );
    const inboundId = rows[0].id;
    seededIds.push(inboundId);

    await loginOffice(page);
    await page.goto(`/office/invitations?q=${encodeURIComponent(resourceId)}`);

    const row = page.getByRole("row").filter({ hasText: `zvoove-ID ${resourceId}` });
    await expect(row.getByText("Wartet auf Freigabe").first()).toBeVisible();
    await expect(row.getByText(/Zurückgehalten, weil der zvoove-Abgleich zwischenzeitlich nicht lückenlos lief/)).toBeVisible();
    await expect(row.getByText("Noch nicht angelegt")).toBeVisible();
    await expect(row.getByRole("button", { name: "Freigeben" })).toBeVisible();

    // Filterable on its own category.
    await page.goto(`/office/invitations?category=awaiting_release&q=${encodeURIComponent(resourceId)}`);
    await expect(page.getByText(`zvoove-ID ${resourceId}`)).toBeVisible();

    // Back to the unfiltered search for this exact candidate before deciding. Once dismissed the
    // candidate legitimately leaves the "Wartet auf Freigabe" category, which would remove the row
    // (and the success notice shown on it) from a category-filtered list during the refresh.
    await page.goto(`/office/invitations?q=${encodeURIComponent(resourceId)}`);
    await expect(row.getByRole("button", { name: "Nicht erforderlich" })).toBeVisible();

    // Cancel does nothing.
    await row.getByRole("button", { name: "Nicht erforderlich" }).click();
    await expect(page.getByRole("heading", { name: "Als nicht erforderlich markieren?" })).toBeVisible();
    await page.getByRole("button", { name: "Abbrechen" }).click();
    const { rows: stillStaged } = await dbPool.query("select status from public.zvoove_inbound_candidates where id = $1", [inboundId]);
    expect(stillStaged[0].status).toBe("awaiting_release");

    // Confirm dismisses.
    await row.getByRole("button", { name: "Nicht erforderlich" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Nicht erforderlich" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Es wird keine Einladung versendet" })).toBeVisible({ timeout: 15_000 });

    const { rows: dismissed } = await dbPool.query(
      "select status, dismissed_by, dismissed_at, applicant_id from public.zvoove_inbound_candidates where id = $1",
      [inboundId],
    );
    expect(dismissed[0].status).toBe("dismissed");
    expect(dismissed[0].dismissed_by).not.toBeNull();
    expect(dismissed[0].dismissed_at).not.toBeNull();
    expect(dismissed[0].applicant_id).toBeNull();
    const { rows: invitations } = await dbPool.query(
      "select 1 from public.applicant_invitations where zvoove_inbound_candidate_id = $1",
      [inboundId],
    );
    expect(invitations).toHaveLength(0);

    // Hidden from the default (Aktiv) view, listed under Anzeige „Nicht erforderlich“ / „Alle“.
    await page.goto(`/office/invitations?q=${encodeURIComponent(resourceId)}`);
    await expect(page.getByRole("row").filter({ hasText: `zvoove-ID ${resourceId}` })).toHaveCount(0);
    await page.goto(`/office/invitations?view=not_required&q=${encodeURIComponent(resourceId)}`);
    const dismissedRow = page.getByRole("row").filter({ hasText: `zvoove-ID ${resourceId}` });
    await expect(dismissedRow.getByText("Nicht erforderlich").first()).toBeVisible();
    await expect(dismissedRow).toHaveAttribute("data-not-required", "true");
    await page.goto(`/office/invitations?view=all&category=dismissed&q=${encodeURIComponent(resourceId)}`);
    await expect(page.getByRole("row").filter({ hasText: `zvoove-ID ${resourceId}` })).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Freigeben" })).toHaveCount(0);
  });

  test("staged candidates: Freigeben releases exactly once; without Zvoove configuration the import stops safely, nothing is sent", async ({
    page,
    dbPool,
  }) => {
    const resourceId = `e2e-einl-${randomUUID().slice(0, 8)}-rel`;
    const { rows } = await dbPool.query<{ id: string }>(
      `insert into public.zvoove_inbound_candidates (zvoove_resource_id, zvoove_office_id, status, staged_reason, staged_at, discovery_source, discovery_continuity)
       values ($1, $2, 'awaiting_release', 'bootstrap', now(), 'candidate_list', 'bootstrap') returning id`,
      [resourceId, MANNHEIM_OFFICE_ID],
    );
    const inboundId = rows[0].id;
    seededIds.push(inboundId);

    await loginOffice(page);
    await page.goto(`/office/invitations?q=${encodeURIComponent(resourceId)}`);

    await page.getByRole("row").filter({ hasText: `zvoove-ID ${resourceId}` }).getByRole("button", { name: "Freigeben" }).click();
    await expect(page.getByRole("heading", { name: "Kandidat freigeben?" })).toBeVisible();
    await expect(page.getByText(/Einladungs-E-Mail sofort an den Kandidaten gesendet/)).toBeVisible();
    await page.getByRole("button", { name: "Freigeben und einladen" }).click();

    await expect(page.getByRole("status").filter({ hasText: /^Freigegeben\./ })).toBeVisible({ timeout: 15_000 });

    const { rows: released } = await dbPool.query(
      "select status, released_by, released_at, applicant_id from public.zvoove_inbound_candidates where id = $1",
      [inboundId],
    );
    expect(released[0].released_by).not.toBeNull();
    expect(released[0].released_at).not.toBeNull();
    // Without ZVOOVE_API_KEY the import stops before any network call: no applicant, no invitation.
    expect(released[0].applicant_id).toBeNull();
    expect(released[0].status).not.toBe("awaiting_release");
    const { rows: invitations } = await dbPool.query(
      "select 1 from public.applicant_invitations where zvoove_inbound_candidate_id = $1",
      [inboundId],
    );
    expect(invitations).toHaveLength(0);
    await expect(page.getByRole("button", { name: "Freigeben" })).toHaveCount(0);
  });

  test("Onboarding nicht erforderlich: an imported applicant is excluded from automatic reminders after an explicit confirmation, and keeps all data", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const resourceId = `e2e-einl-${randomUUID().slice(0, 8)}-nr`;
    const email = `einladungen-nr-${randomUUID()}@example.invalid`;
    const inboundId = await insertPipelineReadyInboundRow(dbPool, resourceId);
    seededIds.push(inboundId);
    const claim = (await serviceClient.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId })).data as { claim_token: string }[];
    const imported = (
      await serviceClient.rpc("zvoove_inbound_import_candidate", {
        p_inbound_candidate_id: inboundId,
        p_claim_token: claim[0].claim_token,
        p_personalnummer: resourceId,
        p_zvoove_resource_id: resourceId,
        p_zvoove_office_id: MANNHEIM_OFFICE_ID,
        p_first_name: "Nora",
        p_last_name: "Nichterforderlich",
        p_email: email,
        p_phone: null,
        p_resume_token_hash: randomUUID().replace(/-/g, "").padEnd(64, "0"),
        p_personalnummer_source: "candidate_id",
      })
    ).data as { applicant_id: string }[];
    const applicantId = imported[0].applicant_id;
    tracker.track(applicantId);
    await dbPool.query(
      "update public.applicants set first_activity_at = now() - interval '3 days', last_activity_at = now() - interval '3 days' where id = $1",
      [applicantId],
    );
    const eligibleBefore = (
      (await serviceClient.rpc("internal_list_automatic_reminder_candidates", { p_category: "standard" })).data as {
        applicant_id: string;
      }[]
    ).map((r) => r.applicant_id);
    // Schedule v2 is anchored on the submission: an applicant who has not submitted is never due.
    expect(eligibleBefore).not.toContain(applicantId);

    await loginOffice(page);
    await page.goto(`/office/invitations?q=${encodeURIComponent(resourceId)}`);
    const row = page.getByRole("row").filter({ hasText: email });
    await row.getByRole("button", { name: "Onboarding nicht erforderlich" }).click();
    await expect(page.getByRole("heading", { name: "Onboarding als nicht erforderlich markieren?" })).toBeVisible();
    await expect(page.getByText(/ein Export ist nicht mehr möglich/)).toBeVisible();
    await page.getByRole("button", { name: "Als nicht erforderlich markieren" }).click();

    // The only row matching this search leaves the default (Aktiv) list on
    // refresh: the confirmation must remain, next to the empty state.
    await expect(page.getByRole("status").filter({ hasText: "als „nicht erforderlich“ markiert" })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("row").filter({ hasText: email })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Keine Treffer" })).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "als „nicht erforderlich“ markiert" })).toBeVisible();

    const { rows: suppression } = await dbPool.query(
      "select reason, suppressed_by from public.applicant_onboarding_suppressions where applicant_id = $1",
      [applicantId],
    );
    expect(suppression).toHaveLength(1);
    expect(suppression[0].reason).toBe("office_not_required");
    expect(suppression[0].suppressed_by).not.toBeNull();
    const eligibleAfter = (
      (await serviceClient.rpc("internal_list_automatic_reminder_candidates", { p_category: "standard" })).data as {
        applicant_id: string;
      }[]
    ).map((r) => r.applicant_id);
    expect(eligibleAfter).not.toContain(applicantId);
    const claimAfter = (
      await serviceClient.rpc("claim_automatic_document_reminder", {
        p_applicant_id: applicantId,
        p_category: "standard",
        p_recipient_email: email,
        p_missing_document_types: ["passport"],
      })
    ).data as unknown[];
    expect(claimAfter).toHaveLength(0);
    // Nothing about the applicant was changed or removed.
    const { rows: applicant } = await dbPool.query("select status, email from public.applicants where id = $1", [applicantId]);
    expect(applicant).toEqual([{ status: "in_progress", email }]);

    // Hidden from the default (Aktiv) view, still reachable via the filters.
    await page.goto(`/office/invitations?q=${encodeURIComponent(resourceId)}`);
    await expect(page.getByRole("row").filter({ hasText: email })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Keine Treffer" })).toBeVisible();
    await page.goto(`/office/invitations?view=not_required&q=${encodeURIComponent(resourceId)}`);
    const after = page.getByRole("row").filter({ hasText: email });
    await expect(after.getByText("Onboarding nicht erforderlich").first()).toBeVisible();
    await expect(after).toHaveAttribute("data-not-required", "true");
    // A real (non-transparent) tint, not the default white row.
    await expect(after).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await page.goto(`/office/invitations?view=all&q=${encodeURIComponent(resourceId)}`);
    await expect(page.getByRole("row").filter({ hasText: email })).toHaveAttribute("data-not-required", "true");
    await expect(after.getByRole("button")).toHaveCount(0);
  });
});
