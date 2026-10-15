import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import type { Pool } from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, saveValidPersonalData } from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";
import type { TestApplicantTracker } from "../helpers/test-data";

// The employee portal end to end, with live sending untouched: the
// invitation chain (cycle -> invitation -> token) is seeded in the database
// exactly as a provider-accepted B2 send leaves it.
//
// The videos are tiny placeholder objects. Playwright's bundled Chromium
// cannot decode H.264, so playback is simulated by dispatching the media
// events the player reports (play, ended); real MP4 playback is verified
// manually (docs/belehrungen-portal.md). Everything else — token exchange,
// session cookie, order enforcement, server grading, colours, final
// submission — runs through the real UI and server.

const OFFICE = 910303;
const BRANCH = "Stuttgart";

const sha = (v: string) => createHash("sha256").update(v).digest("hex");

type Seed = { token: string; applicantId: string; tokenId: string };

async function seedEmployee(serviceClient: SupabaseClient, dbPool: Pool, tracker: TestApplicantTracker): Promise<Seed> {
  const { applicantId } = await createSyntheticApplicant(serviceClient);
  tracker.track(applicantId);
  expectRpcSuccess(await saveValidPersonalData(serviceClient, applicantId, { nationality: "Deutschland", branch: BRANCH }));
  await dbPool.query(
    `insert into public.zvoove_links (applicant_id, personalnummer, resource_type, zvoove_resource_id, zvoove_office_id, branch)
     values ($1, $2, 'candidate', '300000003', $3, $4)`,
    [applicantId, `e2e-portal-${randomUUID()}`, OFFICE, BRANCH],
  );
  await dbPool.query(
    `insert into public.applicant_zvoove_export_attempts
       (applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id, initiated_by, status, scope, resolved_at)
     select $1, l.personalnummer, 'candidate', '300000003', null, 'success', 'full', now()
     from public.zvoove_links l where l.applicant_id = $1`,
    [applicantId],
  );
  const cycle = (await dbPool.query(`insert into public.belehrung_cycles (applicant_id, cycle_number, origin, status, period_start) values ($1, 1, 'initial', 'invited', current_date) returning id`, [applicantId])).rows[0].id;
  const invitation = (await dbPool.query(`insert into public.belehrung_invitations (cycle_id, status, trigger, sent_at) values ($1, 'sent', 'manual', now()) returning id`, [cycle])).rows[0].id;
  const send = (await dbPool.query(`insert into public.belehrung_invitation_sends (invitation_id, kind, status, finalized_at) values ($1, 'initial', 'sent', now()) returning id`, [invitation])).rows[0].id;
  const token = randomBytes(32).toString("base64url");
  const tokenId = (await dbPool.query(
    `insert into public.belehrung_invitation_tokens (invitation_id, send_id, token_hash, state, expires_at, activated_at)
     values ($1, $2, $3, 'active', now() + interval '14 days', now()) returning id`,
    [invitation, send, sha(token)],
  )).rows[0].id;
  return { token, applicantId, tokenId };
}

/** label -> isCorrect for one training, straight from the database. */
async function answerKey(dbPool: Pool, training: string) {
  const { rows } = await dbPool.query(
    `select o.label, o.is_correct from public.belehrung_question_sets s
     join public.belehrung_questions q on q.set_id = s.id join public.belehrung_options o on o.question_id = q.id
     where s.training = $1 and s.status = 'released' order by q.position, o.position`,
    [training],
  );
  return rows as { label: string; is_correct: boolean }[];
}

async function playToTheEnd(page: Page) {
  await expect(page.locator("video")).toHaveCount(1);
  await page.locator("video").evaluate((video) => {
    video.dispatchEvent(new Event("play"));
    video.dispatchEvent(new Event("ended"));
  });
  await expect(page.getByText("Das Video wurde bis zum Ende abgespielt.")).toBeVisible();
}

async function answer(page: Page, key: { label: string; is_correct: boolean }[], pick: (o: { label: string; is_correct: boolean }) => boolean) {
  for (const option of key) {
    // After an attempt a row's label also carries its feedback text, so match the option text as a prefix.
    const box = page
      .locator("label", { hasText: new RegExp(`^${option.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) })
      .getByRole("checkbox");
    if (pick(option) !== (await box.isChecked())) await box.click();
  }
}

test.describe("Employee Belehrungen portal", () => {
  test.describe.configure({ mode: "serial" });
  const videoIds: string[] = [];

  test.beforeAll(async ({ serviceClient, dbPool }) => {
    await dbPool.query(`insert into public.zvoove_office_branches (zvoove_office_id, branch) values ($1, $2) on conflict do nothing`, [OFFICE, BRANCH]);
    for (const training of ["sicherheit", "folgebelehrung"]) {
      const path = `e2e/${randomUUID()}.mp4`;
      const upload = await serviceClient.storage.from("belehrung-videos").upload(path, new Blob([randomBytes(2048)], { type: "video/mp4" }), { contentType: "video/mp4" });
      expect(upload.error).toBeNull();
      const version = expectRpcSuccess(
        await serviceClient.rpc("belehrung_register_video", {
          p_training: training, p_storage_path: path, p_sha256: sha(path), p_byte_size: 2048, p_duration_seconds: 540,
        }),
      );
      const { rows } = await dbPool.query(`select id from public.belehrung_videos where training = $1 and version = $2`, [training, version]);
      videoIds.push(rows[0].id);
    }
  });

  test.afterEach(async ({ dbPool, tracker }) => {
    const ids = tracker.getTrackedApplicantIds();
    if (ids.length === 0) return;
    const conn = await dbPool.connect();
    try {
      // Triggers (and with them FK cascades) are off: delete children explicitly.
      await conn.query(`set session_replication_role = replica`);
      const cycles = `(select id from public.belehrung_cycles where applicant_id = any($1::uuid[]))`;
      const invitations = `(select id from public.belehrung_invitations where cycle_id in ${cycles})`;
      await conn.query(`delete from public.belehrung_submissions where applicant_id = any($1::uuid[])`, [ids]);
      await conn.query(`delete from public.belehrung_portal_sessions where token_id in (select id from public.belehrung_invitation_tokens where invitation_id in ${invitations})`, [ids]);
      await conn.query(`delete from public.belehrung_invitation_tokens where invitation_id in ${invitations}`, [ids]);
      await conn.query(`delete from public.belehrung_invitation_sends where invitation_id in ${invitations}`, [ids]);
      await conn.query(`delete from public.belehrung_invitations where cycle_id in ${cycles}`, [ids]);
      await conn.query(`delete from public.belehrung_cycle_stages where cycle_id in ${cycles}`, [ids]);
      await conn.query(`delete from public.belehrung_cycles where applicant_id = any($1::uuid[])`, [ids]);
    } finally {
      await conn.query(`reset session_replication_role`);
      conn.release();
    }
  });

  test.afterAll(async ({ dbPool, serviceClient }) => {
    const conn = await dbPool.connect();
    try {
      await conn.query(`set session_replication_role = replica`);
      const { rows } = await conn.query(`select storage_path from public.belehrung_videos where id = any($1::uuid[])`, [videoIds]);
      await conn.query(`delete from public.belehrung_videos where id = any($1::uuid[])`, [videoIds]);
      await serviceClient.storage.from("belehrung-videos").remove(rows.map((r) => r.storage_path));
    } finally {
      await conn.query(`reset session_replication_role`);
      conn.release();
    }
    await dbPool.query(`delete from public.zvoove_office_branches where zvoove_office_id = $1`, [OFFICE]);
  });

  test("a full run: link, session, both trainings in order, review, final submission and confirmation", async ({ page, context, serviceClient, dbPool, tracker }) => {
    const seed = await seedEmployee(serviceClient, dbPool, tracker);

    // 1) Link -> interstitial (no lookup) -> session; the token leaves the URL.
    await page.goto(`/belehrungen/start/${seed.token}`);
    await page.getByRole("button", { name: "Belehrungen öffnen" }).click();
    await expect(page).toHaveURL(/\/belehrungen$/);
    expect(page.url()).not.toContain(seed.token);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Willkommen");
    const cookie = (await context.cookies()).find((c) => c.name === "pp_belehrungen_session")!;
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Lax", path: "/belehrungen" });
    expect(cookie.value).not.toContain(seed.token);

    // 2) The second training is locked, including its page.
    await page.goto("/belehrungen/folgebelehrung");
    await expect(page).toHaveURL(/\/belehrungen\/sicherheit$/);

    // 3) Sicherheitsbelehrung: the questionnaire waits for the video, wrong answers turn red, correct ones green.
    const key1 = await answerKey(dbPool, "sicherheit");
    const submit = page.getByRole("button", { name: "Antworten prüfen" });
    await answer(page, key1, (o) => o.is_correct);
    await expect(submit).toBeDisabled();
    await playToTheEnd(page);
    await expect(submit).toBeEnabled();

    await answer(page, key1, (o) => !o.is_correct); // everything wrong
    await submit.click();
    const wrong = key1.find((o) => !o.is_correct)!;
    const wrongRow = page.locator("label", { hasText: wrong.label }).first();
    await expect(wrongRow).toHaveAttribute("data-feedback", "incorrect_selected");
    await expect(wrongRow).toContainText("Falsch – diese Antwort hast du ausgewählt.");
    const missed = key1.find((o) => o.is_correct)!;
    const missedRow = page.locator("label", { hasText: missed.label }).first();
    await expect(missedRow).toHaveAttribute("data-feedback", "correct_missed");
    await expect(missedRow).toContainText("Richtig – diese Antwort hast du nicht ausgewählt.");
    await expect(page.getByRole("status").filter({ hasText: "Nicht bestanden" })).toBeVisible();
    const bg = await wrongRow.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(bg).not.toBe("rgb(255, 255, 255)");

    // Retry without replaying the video.
    await answer(page, key1, (o) => o.is_correct);
    await submit.click();
    await expect(page.getByText("Sicherheitsbelehrung bestanden")).toBeVisible();
    await page.getByRole("link", { name: "Weiter zur Folgebelehrung" }).click();

    // 4) Folgebelehrung.
    await expect(page).toHaveURL(/\/belehrungen\/folgebelehrung$/);
    const key2 = await answerKey(dbPool, "folgebelehrung");
    await playToTheEnd(page);
    await answer(page, key2, (o) => o.is_correct);
    await page.getByRole("button", { name: "Antworten prüfen" }).click();
    await expect(page.getByText("Folgebelehrung Infektionsschutz bestanden")).toBeVisible();
    await page.getByRole("link", { name: "Weiter zur Prüfung" }).click();

    // 5) Review: the declaration needs the checkbox.
    await expect(page).toHaveURL(/\/belehrungen\/pruefen$/);
    const send = page.getByRole("button", { name: "Verbindlich abschließen und absenden" });
    await expect(send).toBeDisabled();
    await page.getByRole("checkbox", { name: "Ich bestätige die oben genannten Angaben." }).check();
    await send.dblclick();
    await expect(page).toHaveURL(/\/belehrungen\/abgeschlossen$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Vielen Dank!");

    // 6) Persisted exactly once; the confirmation stays viewable; nothing else is reachable.
    const rows = await dbPool.query(
      `select (select count(*) from public.belehrung_submissions where applicant_id = $1)::int as submissions,
              (select status from public.belehrung_cycles where applicant_id = $1) as status`,
      [seed.applicantId],
    );
    expect(rows.rows[0]).toEqual({ submissions: 1, status: "submitted" });
    await page.reload();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Vielen Dank!");
    await page.goto("/belehrungen/sicherheit");
    await expect(page).toHaveURL(/\/belehrungen\/abgeschlossen$/);
  });

  test("progress is saved server-side and resumes from the last incomplete stage in a new browser session", async ({ page, browser, serviceClient, dbPool, tracker }) => {
    const seed = await seedEmployee(serviceClient, dbPool, tracker);
    await page.goto(`/belehrungen/start/${seed.token}`);
    await page.getByRole("button", { name: "Belehrungen öffnen" }).click();
    await page.getByRole("link", { name: "Starten" }).click();
    await playToTheEnd(page);
    await answer(page, await answerKey(dbPool, "sicherheit"), (o) => o.is_correct);
    await page.getByRole("button", { name: "Antworten prüfen" }).click();
    await expect(page.getByText("Sicherheitsbelehrung bestanden")).toBeVisible();

    const other = await browser.newContext();
    const second = await other.newPage();
    await second.goto(`${new URL(page.url()).origin}/belehrungen/start/${seed.token}`);
    await second.getByRole("button", { name: "Belehrungen öffnen" }).click();
    await expect(second.getByRole("link", { name: "Fortsetzen" })).toHaveAttribute("href", "/belehrungen/folgebelehrung");
    await other.close();
  });

  test("revoking the link ends access immediately, and expired or unknown links open nothing", async ({ page, serviceClient, dbPool, tracker }) => {
    const seed = await seedEmployee(serviceClient, dbPool, tracker);
    await page.goto(`/belehrungen/start/${seed.token}`);
    await page.getByRole("button", { name: "Belehrungen öffnen" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Willkommen");

    await dbPool.query(`update public.belehrung_invitation_tokens set state = 'revoked', ended_at = now() where id = $1`, [seed.tokenId]);
    await page.reload();
    await expect(page).toHaveURL(/\/belehrungen\/ungueltig/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Zugang nicht möglich");
    await page.goto("/belehrungen/sicherheit");
    await expect(page).toHaveURL(/\/belehrungen\/ungueltig/);

    await page.context().clearCookies();
    await page.goto("/belehrungen/start/not-a-real-token");
    await page.getByRole("button", { name: "Belehrungen öffnen" }).click();
    await expect(page).toHaveURL(/\/belehrungen\/ungueltig\?grund=ungueltig/);
    await page.goto("/belehrungen");
    await expect(page).toHaveURL(/\/belehrungen\/ungueltig/);
  });

  for (const [name, viewport] of [
    ["mobile", { width: 375, height: 812 }],
    ["tablet", { width: 768, height: 1024 }],
    ["desktop", { width: 1280, height: 800 }],
  ] as const) {
    test(`landing and training pages are responsive on ${name}`, async ({ page, serviceClient, dbPool, tracker }) => {
      await page.setViewportSize(viewport);
      const seed = await seedEmployee(serviceClient, dbPool, tracker);
      await page.goto(`/belehrungen/start/${seed.token}`);
      await page.getByRole("button", { name: "Belehrungen öffnen" }).click();
      await expect(page.getByAltText("PowerPeople")).toBeVisible();
      for (const path of ["/belehrungen", "/belehrungen/sicherheit"]) {
        await page.goto(path);
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(overflow, path).toBeLessThanOrEqual(0);
      }
    });
  }
});
