import { createHash, randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { test, expect } from "../helpers/e2e/fixtures";
import type { TestApplicantTracker } from "../helpers/test-data";

// Office "Erinnern" (manual Einladungs-Erinnerung). The E2E web server
// runs with RESEND_API_KEY empty (see playwright.config.ts), so the real
// Server Action, the real RPCs and the real history all run, but the
// email step fails closed before any network call — no email is ever
// sent. The success rendering is covered by finalizing a claimed row
// through the real RPCs, exactly what the action does after a send.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;
const MANNHEIM_OFFICE_ID = 100;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

/** Imported applicant whose invitation was really sent (known raw token), through the real RPCs. */
async function seedInvited(
  serviceClient: SupabaseClient,
  dbPool: Pool,
  tracker: TestApplicantTracker,
  seededIds: string[],
  lastName: string,
) {
  const resourceId = `e2e-erinn-${randomUUID().slice(0, 8)}`;
  const discovered = (await serviceClient.rpc("zvoove_inbound_discover_candidate_unleased", { p_zvoove_resource_id: resourceId }))
    .data as { id: string }[];
  const inboundId = discovered[0].id;
  seededIds.push(inboundId);
  const claim = (await serviceClient.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId })).data as { claim_token: string }[];
  const email = `erinnerung-e2e-${randomUUID()}@example.invalid`;
  const imported = (
    await serviceClient.rpc("zvoove_inbound_import_candidate", {
      p_inbound_candidate_id: inboundId,
      p_claim_token: claim[0].claim_token,
      p_personalnummer: resourceId,
      p_zvoove_resource_id: resourceId,
      p_zvoove_office_id: MANNHEIM_OFFICE_ID,
      p_first_name: "Erika",
      p_last_name: lastName,
      p_email: email,
      p_phone: null,
      p_resume_token_hash: randomUUID().replace(/-/g, "").padEnd(64, "0"),
      p_personalnummer_source: "candidate_id",
    })
  ).data as { applicant_id: string }[];
  const applicantId = imported[0].applicant_id;
  tracker.track(applicantId);
  await dbPool.query(
    `insert into public.applicant_invitations (zvoove_inbound_candidate_id, applicant_id, status)
     values ($1, $2, 'pending') on conflict (zvoove_inbound_candidate_id) do nothing`,
    [inboundId, applicantId],
  );
  const invitationId = (
    await dbPool.query<{ id: string }>("select id from public.applicant_invitations where zvoove_inbound_candidate_id = $1", [inboundId])
  ).rows[0].id;
  const rawToken = randomUUID();
  const claimed = (await serviceClient.rpc("claim_zvoove_invitation", { p_id: invitationId })).data as { claim_token: string }[];
  const attempt = (
    await serviceClient.rpc("create_zvoove_invitation_attempt", {
      p_invitation_id: invitationId,
      p_claim_token: claimed[0].claim_token,
      p_token_hash: sha256(rawToken),
      p_expires_at: new Date(Date.now() + 3 * 86_400_000).toISOString(),
    })
  ).data as { attempt_id: string }[];
  await serviceClient.rpc("finalize_zvoove_invitation_attempt", {
    p_attempt_id: attempt[0].attempt_id,
    p_claim_token: claimed[0].claim_token,
    p_status: "sent",
    p_error_code: null,
  });
  return { resourceId, inboundId, applicantId, email, rawToken };
}

test.describe("Office Einladungs-Erinnerung", () => {
  const seededIds: string[] = [];

  test.afterEach(async ({ dbPool }) => {
    if (seededIds.length > 0) {
      await dbPool.query("delete from public.zvoove_inbound_candidates where id = any($1::uuid[])", [seededIds]);
      seededIds.length = 0;
    }
  });

  test("Erinnern is offered right after the invitation; an undeliverable send is an error and never a successful Einladungs-Erinnerung", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const lastName = `Erinner${randomUUID().slice(0, 6)}`;
    const c = await seedInvited(serviceClient, dbPool, tracker, seededIds, lastName);

    await loginOffice(page);
    await page.goto(`/office/invitations?q=${encodeURIComponent(c.resourceId)}`);
    await expect(page.getByRole("columnheader", { name: "Erinnerung" })).toBeVisible();

    await page.getByRole("button", { name: "Erinnern" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Der Versand der Erinnerung ist fehlgeschlagen" })).toBeVisible({ timeout: 15_000 });

    const { rows } = await dbPool.query<{ reminder_type: string; status: string; sent_at: string | null; consumed: boolean }>(
      `select r.reminder_type, r.status, r.sent_at, (t.consumed_at is not null) as consumed
       from public.applicant_document_reminders r
       join public.applicant_recovery_tokens t on t.id = r.recovery_token_id
       where r.applicant_id = $1`,
      [c.applicantId],
    );
    expect(rows).toEqual([{ reminder_type: "invitation_reminder", status: "failed", sent_at: null, consumed: true }]);

    // The failed attempt is visible as failed in the Kommunikationsverlauf, never as sent.
    await page.goto("/office/communication-history");
    const row = page.getByRole("row", { name: new RegExp(lastName) });
    await expect(row.getByText("Einladungs-Erinnerung")).toBeVisible();
    await expect(row.getByText("Fehlgeschlagen")).toBeVisible();
    await expect(row.getByText("Gesendet")).toHaveCount(0);
  });

  test("a sent Einladungs-Erinnerung appears in the Kommunikationsverlauf with its own badge, next to the existing types", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const lastName = `Verlauf${randomUUID().slice(0, 6)}`;
    const c = await seedInvited(serviceClient, dbPool, tracker, seededIds, lastName);
    const officeUserId = (await dbPool.query<{ id: string }>("select id from auth.users where email = $1", [OFFICE_EMAIL])).rows[0].id;

    const claimed = (
      await serviceClient.rpc("office_claim_invitation_reminder", {
        p_inbound_candidate_id: c.inboundId,
        p_office_user_id: officeUserId,
        p_office_branch: "Mannheim",
        p_token_hash: sha256(randomUUID()),
        p_fresh_expires_at: new Date(Date.now() + 3 * 86_400_000).toISOString(),
      })
    ).data as { outcome: string; reminder_id: string }[];
    expect(claimed[0].outcome).toBe("claimed");
    await serviceClient.rpc("office_finalize_invitation_reminder", {
      p_reminder_id: claimed[0].reminder_id,
      p_office_user_id: officeUserId,
      p_status: "sent",
    });

    await loginOffice(page);
    await page.goto("/office/communication-history");

    const row = page.getByRole("row", { name: new RegExp(lastName) });
    const badge = row.getByText("Einladungs-Erinnerung");
    await expect(badge).toBeVisible();
    await expect(badge).toHaveClass(/bg-sky-50/);
    await expect(row.getByText("Gesendet")).toBeVisible();
  });

  test("a submitted applicant has no Erinnern action", async ({ page, serviceClient, dbPool, tracker }) => {
    const lastName = `Fertig${randomUUID().slice(0, 6)}`;
    const c = await seedInvited(serviceClient, dbPool, tracker, seededIds, lastName);
    await dbPool.query("update public.applicants set status = 'submitted' where id = $1", [c.applicantId]);

    await loginOffice(page);
    await page.goto(`/office/invitations?q=${encodeURIComponent(c.resourceId)}`);

    await expect(page.getByText(c.resourceId)).toBeVisible();
    await expect(page.getByRole("button", { name: "Erinnern" })).toHaveCount(0);
  });
});
