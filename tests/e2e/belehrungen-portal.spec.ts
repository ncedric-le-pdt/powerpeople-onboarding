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

type Option = { label: string; is_correct: boolean; question: number; position: number };

/** Every option of the current set of one training with its answer flag, straight from the database. */
async function answerKey(dbPool: Pool, training: string): Promise<Option[]> {
  const { rows } = await dbPool.query(
    `select o.label, o.is_correct, q.position as question, o.position
     from public.belehrung_question_sets s
     join public.belehrung_questions q on q.set_id = s.id join public.belehrung_options o on o.question_id = q.id
     where s.training = $1 and s.status = 'released' order by q.position, o.position`,
    [training],
  );
  return rows as Option[];
}

const rightOnes = (key: Option[]) => key.filter((o) => o.is_correct);
const wrongOne = (key: Option[], question: number) => key.find((o) => o.question === question && !o.is_correct)!;
const rowOf = (page: Page, option: Option) =>
  page.locator("label", { hasText: option.label.replace(/\s+/g, " ") }).first();
const colors = (row: ReturnType<typeof rowOf>) =>
  row.evaluate((el) => {
    const style = getComputedStyle(el);
    return { background: style.backgroundColor, color: style.color };
  });

/**
 * Playwright's Chromium cannot decode H.264, so no real playback (and no real
 * progress) can happen. The honest-playback state the server verifies is put
 * into the database directly, and the player's media events are dispatched;
 * the verification rules themselves are tested against the database in
 * tests/integration/database/belehrungen-portal.test.ts and, below, by an
 * end claim WITHOUT verified progress.
 */
async function seedVerifiedPlayback(dbPool: Pool, applicantId: string, stage: string) {
  await dbPool.query(
    `update public.belehrung_cycle_stages s
        set verified_position_seconds = v.duration_seconds, progress_position_seconds = v.duration_seconds,
            progress_reported_at = now() - interval '10 seconds'
       from public.belehrung_videos v
      where v.id = s.video_id and s.stage = $2
        and s.cycle_id = (select id from public.belehrung_cycles where applicant_id = $1)`,
    [applicantId, stage],
  );
}

/**
 * Reports play and the end to the player the way the browser would.
 *
 * The player re-fetches its signed URL after a media error (components/belehrungen/video-player.tsx) and keys the
 * <video> on that URL, so the element is replaced whenever the new URL differs. The fixture video is not decodable,
 * so this happens in every run, depending on whether the new signed URL differs from the old one (it carries a
 * per-second timestamp). A Locator resolves its element first and runs the function later: in that gap the element
 * could be replaced, the events went to a detached node and React ignores events from an unmounted element, so no
 * start/end request was ever sent (CI diagnostics: the node was detached in every failing attempt, connected in every
 * passing one). Resolve and dispatch in one page task instead: the element in the document at that moment is the one
 * React has mounted, and its handlers run synchronously, so a replacement afterwards cannot lose the events.
 */
async function dispatchPlayAndEnd(page: Page) {
  await expect(page.locator("video")).toHaveCount(1);
  await page.evaluate(() => {
    const video = document.querySelector("video");
    if (!video) throw new Error("no <video> element to report playback to");
    video.dispatchEvent(new Event("play"));
    video.dispatchEvent(new Event("ended"));
  });
}

async function playToTheEnd(page: Page, dbPool: Pool, applicantId: string, stage: string) {
  await expect(page.locator("video")).toHaveCount(1);
  await seedVerifiedPlayback(dbPool, applicantId, stage);
  await dispatchPlayAndEnd(page);
  await expect(page.getByText("Das Video wurde bis zum Ende abgespielt.")).toBeVisible();
}

/** Chooses the given options (one per question); a radio group allows exactly one choice per question. */
async function choose(page: Page, options: Option[]) {
  for (const option of options) await rowOf(page, option).getByRole("radio").check();
}

/** The session hash the database sees for the portal cookie (SHA-256 of the cookie value). */
async function sessionHash(page: Page) {
  const cookie = (await page.context().cookies()).find((c) => c.name === "pp_belehrungen_session")!;
  return sha(cookie.value);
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
      await conn.query(`delete from public.belehrung_completion_exports where applicant_id = any($1::uuid[])`, [ids]);
      await conn.query(`delete from public.belehrung_completion_documents where applicant_id = any($1::uuid[])`, [ids]);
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

    // 3) Sicherheitsbelehrung: video first, the questions do not exist before playback has ended.
    const key1 = await answerKey(dbPool, "sicherheit");
    expect(key1).toHaveLength(9);
    await expect(page.getByText("1. Video ansehen")).toBeVisible();
    await expect(page.getByText("2. Fragen beantworten")).toHaveCount(0);
    await expect(page.getByRole("radio")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Antworten prüfen" })).toHaveCount(0);
    expect(await page.content()).not.toContain("Was tust du im Notfall?");

    // The database refuses the same thing when asked directly (no UI involved).
    const hash = await sessionHash(page);
    const early = await serviceClient.rpc("belehrung_portal_get_questions", { p_session_hash: hash, p_stage: "sicherheit" });
    expect(early.data).toEqual({ outcome: "video_required" });
    const earlyGrade = await serviceClient.rpc("belehrung_portal_grade", {
      p_session_hash: hash,
      p_stage: "sicherheit",
      p_answers: {},
    });
    expect(earlyGrade.data).toEqual({ outcome: "video_required" });

    await playToTheEnd(page, dbPool, seed.applicantId, "sicherheit");

    // Exactly three questions with A/B/C options appear below the video.
    await expect(page.getByText("2. Fragen beantworten")).toBeVisible();
    await expect(page.getByRole("group")).toHaveCount(3);
    await expect(page.getByRole("radio")).toHaveCount(9);
    await expect(page.getByText("Frage 1 von 3: Was tust du im Notfall?")).toBeVisible();
    for (const letter of ["A)", "B)", "C)"]) await expect(page.getByText(letter, { exact: true })).toHaveCount(3);
    const videoBox = (await page.locator("video").boundingBox())!;
    const firstQuestionBox = (await page.getByText("Frage 1 von 3").boundingBox())!;
    expect(firstQuestionBox.y).toBeGreaterThan(videoBox.y + videoBox.height);

    // A reload keeps them (the database now delivers them with the stage).
    await page.reload();
    await expect(page.getByRole("radio")).toHaveCount(9);

    // Every question must be answered: one answer is not enough.
    const submit = page.getByRole("button", { name: "Antworten prüfen" });
    await expect(submit).toBeDisabled();
    await choose(page, rightOnes(key1).slice(0, 1));
    await expect(submit).toBeDisabled();
    await choose(page, rightOnes(key1).slice(1, 2));
    await expect(submit).toBeDisabled();
    // Choosing triggers no grading and no colour at all, and answers can be changed freely.
    await choose(page, [wrongOne(key1, 1)]);
    await choose(page, [rightOnes(key1)[0]]);
    await expect(page.locator("[data-feedback]")).toHaveCount(0);
    expect(await page.locator("label").evaluateAll((els) => els.map((el) => el.className).join(" "))).not.toMatch(/bg-green|bg-red/);
    const early_attempts = await dbPool.query(
      `select attempt_count from public.belehrung_cycle_stages where cycle_id = (select id from public.belehrung_cycles where applicant_id = $1) and stage = 'sicherheit'`,
      [seed.applicantId],
    );
    expect(early_attempts.rows[0].attempt_count).toBe(0);

    // 2/3: question 3 wrong. Only the SELECTED answers are coloured: wrong pick red, right picks green, whole row.
    await choose(page, [wrongOne(key1, 3)]);
    await submit.click();
    const wrong3 = wrongOne(key1, 3);
    const right3 = rightOnes(key1)[2];
    const wrongRow = rowOf(page, wrong3);
    const rightRowUnselected = rowOf(page, right3);
    await expect(wrongRow).toHaveAttribute("data-feedback", "incorrect");
    await expect(wrongRow).toContainText("Falsch – diese Antwort hast du ausgewählt.");
    const selectedRight = rowOf(page, rightOnes(key1)[0]);
    await expect(selectedRight).toHaveAttribute("data-feedback", "correct");
    await expect(selectedRight).toContainText("Richtig – diese Antwort hast du ausgewählt.");
    const red = await colors(wrongRow);
    const green = await colors(selectedRight);
    expect(red.background).not.toBe(green.background);
    expect(red.background).not.toBe("rgb(255, 255, 255)");
    expect(green.background).not.toBe("rgb(255, 255, 255)");
    expect(red.color).not.toBe(green.color); // the text colour changes with the background
    await expect(rowOf(page, rightOnes(key1)[1])).toHaveAttribute("data-feedback", "correct");

    // The correct answer of the failed question was NOT selected: it is not highlighted or disclosed in any way.
    await expect(rightRowUnselected).not.toHaveAttribute("data-feedback", /.*/);
    expect((await colors(rightRowUnselected)).background).toBe("rgb(255, 255, 255)");
    await expect(rightRowUnselected).not.toContainText(/Richtig|Falsch|ausgewählt/);
    expect(await rightRowUnselected.locator("svg").count()).toBe(0);
    await expect(page.locator('[data-feedback="correct"]')).toHaveCount(2);
    await expect(page.locator('[data-feedback="incorrect"]')).toHaveCount(1);
    expect(await page.locator("body").innerText()).not.toMatch(/nicht ausgewählt|richtige Antwort|Lösung/i);
    await expect(page.getByRole("status").filter({ hasText: "Nicht bestanden" })).toContainText("Frage 3");
    await expect(page.getByText("bestanden. Dein Fortschritt")).toHaveCount(0);

    // „Erneut versuchen“: selections and feedback are reset, the video is not needed again.
    await expect(submit).toHaveCount(0);
    await page.getByRole("button", { name: "Erneut versuchen" }).click();
    await expect(page.locator("[data-feedback]")).toHaveCount(0);
    for (const radio of await page.getByRole("radio").all()) await expect(radio).not.toBeChecked();
    await expect(page.getByRole("button", { name: "Antworten prüfen" })).toBeDisabled();

    // Retries are unlimited: everything wrong, then everything right.
    await choose(page, [1, 2, 3].map((n) => wrongOne(key1, n)));
    await page.getByRole("button", { name: "Antworten prüfen" }).click();
    await expect(page.locator('[data-feedback="incorrect"]')).toHaveCount(3);
    await expect(page.locator('[data-feedback="correct"]')).toHaveCount(0); // nothing green: no right answer is marked
    await expect(page.getByRole("status").filter({ hasText: "Nicht bestanden" })).toContainText("Frage 1, 2, 3");
    await page.getByRole("button", { name: "Erneut versuchen" }).click();

    await choose(page, rightOnes(key1));
    await page.getByRole("button", { name: "Antworten prüfen" }).click();
    await expect(page.locator('[data-feedback="correct"]')).toHaveCount(3);
    await expect(page.getByRole("button", { name: "Erneut versuchen" })).toHaveCount(0);
    await expect(page.getByText("Sicherheitsbelehrung bestanden")).toBeVisible();
    const attempts = await dbPool.query(
      `select attempt_count from public.belehrung_cycle_stages where cycle_id = (select id from public.belehrung_cycles where applicant_id = $1) and stage = 'sicherheit'`,
      [seed.applicantId],
    );
    expect(attempts.rows[0].attempt_count).toBe(3);

    // The final confirmation is still locked while the Folgebelehrung is open.
    await page.goto("/belehrungen/pruefen");
    await expect(page.getByRole("button", { name: "Verbindlich abschließen und absenden" })).toBeDisabled();
    const tooEarly = await serviceClient.rpc("belehrung_portal_submit", {
      p_session_hash: hash,
      p_confirmed: true,
      p_confirmation_text_version: "e2e",
      p_confirmation_text: "x",
    });
    expect(tooEarly.data).toEqual({ outcome: "incomplete" });
    await page.goto("/belehrungen/sicherheit");
    await page.getByRole("link", { name: "Weiter zur Folgebelehrung" }).click();

    // 4) Folgebelehrung: same rules, 3/3 passes at once.
    await expect(page).toHaveURL(/\/belehrungen\/folgebelehrung$/);
    const key2 = await answerKey(dbPool, "folgebelehrung");
    await expect(page.getByRole("radio")).toHaveCount(0);
    await playToTheEnd(page, dbPool, seed.applicantId, "folgebelehrung");
    await expect(page.getByRole("radio")).toHaveCount(9);
    await choose(page, rightOnes(key2));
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

    // BEL-P3: the completion PDF is generated in the background after the submission: one finalized,
    // verified row and exactly one private object, without the employee seeing anything of it.
    await expect
      .poll(
        async () =>
          (await dbPool.query(`select status from public.belehrung_completion_documents where applicant_id = $1`, [seed.applicantId])).rows[0]?.status,
        { timeout: 30_000 },
      )
      .toBe("finalized");
    const completion = await dbPool.query(
      `select d.storage_path, d.byte_size, (select count(*) from storage.objects o where o.bucket_id = 'belehrung-completion-documents' and o.name like $1 || '/%')::int as objects
         from public.belehrung_completion_documents d where d.applicant_id = $1::uuid`,
      [seed.applicantId],
    );
    expect(completion.rows).toHaveLength(1);
    expect(completion.rows[0].objects).toBe(1);
    expect(completion.rows[0].byte_size).toBeGreaterThan(1000);
    await page.reload();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Vielen Dank!");
    await page.goto("/belehrungen/sicherheit");
    await expect(page).toHaveURL(/\/belehrungen\/abgeschlossen$/);
  });

  test("a player that claims the end without verified playback (seeking to the end) unlocks nothing", async ({ page, serviceClient, dbPool, tracker }) => {
    const seed = await seedEmployee(serviceClient, dbPool, tracker);
    await page.goto(`/belehrungen/start/${seed.token}`);
    await page.getByRole("button", { name: "Belehrungen öffnen" }).click();
    await expect(page).toHaveURL(/\/belehrungen$/);
    await page.goto("/belehrungen/sicherheit");

    // The player reports play and the end at once, as after dragging the slider to the very end.
    await dispatchPlayAndEnd(page);
    await expect(page.getByRole("alert").filter({ hasText: "noch nicht vollständig angesehen" })).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "Vorspulen zählt nicht" })).toBeVisible();
    await expect(page.getByText("Das Video wurde bis zum Ende abgespielt.")).toHaveCount(0);
    await expect(page.getByText("2. Fragen beantworten")).toHaveCount(0);
    await expect(page.getByRole("radio")).toHaveCount(0);
    expect(await page.content()).not.toContain("Was tust du im Notfall?");

    // Nothing was unlocked in the database either, and a reload shows no questions.
    const stage = await dbPool.query(
      `select video_ended_at, verified_position_seconds from public.belehrung_cycle_stages
        where cycle_id = (select id from public.belehrung_cycles where applicant_id = $1) and stage = 'sicherheit'`,
      [seed.applicantId],
    );
    expect(stage.rows[0]).toEqual({ video_ended_at: null, verified_position_seconds: 0 });
    await page.reload();
    await expect(page.getByRole("radio")).toHaveCount(0);

    // Once the playback has been verified the very same end claim is accepted.
    await seedVerifiedPlayback(dbPool, seed.applicantId, "sicherheit");
    await dispatchPlayAndEnd(page);
    await expect(page.getByText("Das Video wurde bis zum Ende abgespielt.")).toBeVisible();
    await expect(page.getByRole("radio")).toHaveCount(9);
  });

  test("a stage that pinned the historical five-question set still works with checkboxes", async ({ page, serviceClient, dbPool, tracker }) => {
    const seed = await seedEmployee(serviceClient, dbPool, tracker);
    await dbPool.query(
      `insert into public.belehrung_cycle_stages (cycle_id, stage, video_id, question_set_id)
       select c.id, 'sicherheit', v.id, (select id from public.belehrung_question_sets where training = 'sicherheit' and version = 1)
       from public.belehrung_cycles c, public.belehrung_videos v
       where c.applicant_id = $1 and v.training = 'sicherheit' and v.status = 'released'`,
      [seed.applicantId],
    );
    await page.goto(`/belehrungen/start/${seed.token}`);
    await page.getByRole("button", { name: "Belehrungen öffnen" }).click();
    await expect(page).toHaveURL(/\/belehrungen$/); // the session cookie is set once the landing page shows
    await page.goto("/belehrungen/sicherheit");
    await expect(page.getByRole("checkbox")).toHaveCount(0); // still hidden before playback
    await playToTheEnd(page, dbPool, seed.applicantId, "sicherheit");
    await expect(page.getByRole("group")).toHaveCount(5);
    await expect(page.getByRole("checkbox")).toHaveCount(15);
    await expect(page.getByText("Es können mehrere richtig sein.").first()).toBeVisible();
    await expect(page.getByRole("radio")).toHaveCount(0);
  });

  test("progress is saved server-side and resumes from the last incomplete stage in a new browser session", async ({ page, browser, serviceClient, dbPool, tracker }) => {
    const seed = await seedEmployee(serviceClient, dbPool, tracker);
    await page.goto(`/belehrungen/start/${seed.token}`);
    await page.getByRole("button", { name: "Belehrungen öffnen" }).click();
    await page.getByRole("link", { name: "Starten" }).click();
    await playToTheEnd(page, dbPool, seed.applicantId, "sicherheit");
    await choose(page, rightOnes(await answerKey(dbPool, "sicherheit")));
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
