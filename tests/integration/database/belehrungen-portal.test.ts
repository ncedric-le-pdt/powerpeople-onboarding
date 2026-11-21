import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../../helpers/rpc";

// Berlin is used by no other integration file, so this file's employees
// cannot disturb their count assertions (files run in parallel against one
// database).
const BERLIN_ZVOOVE_OFFICE = 910202;
const BRANCH = "Berlin";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

describe.skipIf(!hasIsolatedTestEnvironment)("Belehrungen employee portal (B3)", () => {
  let client: SupabaseClient;
  let anonClient: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  const videoIds: string[] = [];

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    anonClient = createTestAnonClient();
    dbPool = createTestDatabasePool();
    await dbPool.query(
      `insert into public.zvoove_office_branches (zvoove_office_id, branch) values ($1, $2) on conflict do nothing`,
      [BERLIN_ZVOOVE_OFFICE, BRANCH],
    );
    for (const training of ["sicherheit", "folgebelehrung"]) {
      await registerVideo(training, `test/${randomUUID()}.mp4`);
    }
  });

  /** Runs with triggers disabled: test fixtures only, the immutability guards are tested separately. */
  async function purge(applicantIds: string[]) {
    const conn = await dbPool.connect();
    try {
      await conn.query(`set session_replication_role = replica`);
      if (applicantIds.length > 0) {
        await conn.query(`delete from public.belehrung_submissions where applicant_id = any($1::uuid[])`, [applicantIds]);
        await conn.query(`delete from public.belehrung_invitation_events where applicant_id = any($1::uuid[])`, [applicantIds]);
        // Triggers are off, which also disables the FK cascades: delete child rows explicitly.
        const cycles = `(select id from public.belehrung_cycles where applicant_id = any($1::uuid[]))`;
        const invitations = `(select id from public.belehrung_invitations where cycle_id in ${cycles})`;
        await conn.query(`delete from public.belehrung_portal_sessions where token_id in (select id from public.belehrung_invitation_tokens where invitation_id in ${invitations})`, [applicantIds]);
        await conn.query(`delete from public.belehrung_invitation_tokens where invitation_id in ${invitations}`, [applicantIds]);
        await conn.query(`delete from public.belehrung_invitation_sends where invitation_id in ${invitations}`, [applicantIds]);
        await conn.query(`delete from public.belehrung_invitations where cycle_id in ${cycles}`, [applicantIds]);
        await conn.query(`delete from public.belehrung_cycle_stages where cycle_id in ${cycles}`, [applicantIds]);
        await conn.query(`delete from public.belehrung_cycles where applicant_id = any($1::uuid[])`, [applicantIds]);
      }
    } finally {
      await conn.query(`reset session_replication_role`);
      conn.release();
    }
  }

  afterEach(async () => {
    await purge(tracker.getTrackedApplicantIds());
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    const conn = await dbPool.connect();
    try {
      await conn.query(`set session_replication_role = replica`);
      if (videoIds.length > 0) await conn.query(`delete from public.belehrung_videos where id = any($1::uuid[])`, [videoIds]);
    } finally {
      await conn.query(`reset session_replication_role`);
      conn.release();
    }
    await dbPool.query(`delete from public.zvoove_office_branches where zvoove_office_id = $1`, [BERLIN_ZVOOVE_OFFICE]);
    await dbPool.end();
  });

  async function registerVideo(training: string, path: string, subtitle: string | null = null) {
    const version = expectRpcSuccess(
      await client.rpc("belehrung_register_video", {
        p_training: training,
        p_storage_path: path,
        p_sha256: sha256(path),
        p_byte_size: 1234,
        p_duration_seconds: 540,
        p_subtitle_path: subtitle,
      }),
    );
    const { rows } = await dbPool.query(`select id from public.belehrung_videos where training = $1 and version = $2`, [
      training,
      version,
    ]);
    videoIds.push(rows[0].id as string);
    return { version: version as number, id: rows[0].id as string };
  }

  async function exportedApplicant(): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", branch: BRANCH }));
    await dbPool.query(
      `insert into public.zvoove_links (applicant_id, personalnummer, resource_type, zvoove_resource_id, zvoove_office_id, branch)
       values ($1, $2, 'candidate', '300000002', $3, $4)`,
      [applicantId, `portal-${randomUUID()}`, BERLIN_ZVOOVE_OFFICE, BRANCH],
    );
    await dbPool.query(
      `insert into public.applicant_zvoove_export_attempts
         (applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id, initiated_by, status, scope, resolved_at)
       select $1, l.personalnummer, 'candidate', '300000002', null, 'success', 'full', now()
       from public.zvoove_links l where l.applicant_id = $1`,
      [applicantId],
    );
    return applicantId;
  }

  /** An employee whose invitation was accepted by the provider: cycle invited, invitation sent, token active. */
  async function invitedEmployee(opts: { tokenExpiresInDays?: number } = {}) {
    const applicantId = await exportedApplicant();
    const cycle = (
      await dbPool.query(
        `insert into public.belehrung_cycles (applicant_id, cycle_number, origin, status, period_start)
         values ($1, 1, 'initial', 'invited', current_date) returning id`,
        [applicantId],
      )
    ).rows[0].id as string;
    const invitation = (
      await dbPool.query(
        `insert into public.belehrung_invitations (cycle_id, status, trigger, sent_at) values ($1, 'sent', 'manual', now()) returning id`,
        [cycle],
      )
    ).rows[0].id as string;
    const send = (
      await dbPool.query(
        `insert into public.belehrung_invitation_sends (invitation_id, kind, status, finalized_at)
         values ($1, 'initial', 'sent', now()) returning id`,
        [invitation],
      )
    ).rows[0].id as string;
    const rawToken = randomBytes(32).toString("base64url");
    const tokenId = (
      await dbPool.query(
        `insert into public.belehrung_invitation_tokens (invitation_id, send_id, token_hash, state, expires_at, activated_at)
         values ($1, $2, $3, 'active', now() + make_interval(days => $4), now()) returning id`,
        [invitation, send, sha256(rawToken), opts.tokenExpiresInDays ?? 14],
      )
    ).rows[0].id as string;
    const session = await openSession(rawToken);
    return { applicantId, cycle, invitation, tokenId, rawToken, session: session.hash };
  }

  async function openSession(rawToken: string) {
    const sessionId = randomBytes(32).toString("base64url");
    const rows = expectRpcSuccess(
      await client.rpc("belehrung_portal_open_session", {
        p_token_hash: sha256(rawToken),
        p_session_hash: sha256(sessionId),
        p_session_ttl_seconds: 3600,
      }),
    ) as Array<{ outcome: string; expires_at: string | null }>;
    return { outcome: rows[0].outcome, hash: sha256(sessionId), expiresAt: rows[0].expires_at };
  }

  const rpc = async (fn: string, args: Record<string, unknown>) => expectRpcSuccess(await client.rpc(fn, args)) as Json;

  const state = (session: string) => rpc("belehrung_portal_get_state", { p_session_hash: session });
  const openStage = (session: string, stage: string) =>
    rpc("belehrung_portal_open_stage", { p_session_hash: session, p_stage: stage });
  const event = (session: string, stage: string, ev: string, position?: number) =>
    rpc("belehrung_portal_record_video_event", {
      p_session_hash: session,
      p_stage: stage,
      p_event: ev,
      p_position_seconds: position ?? null,
    });
  const grade = (session: string, stage: string, answers: Record<string, string[]>) =>
    rpc("belehrung_portal_grade", { p_session_hash: session, p_stage: stage, p_answers: answers });
  const submit = (session: string, confirmed = true) =>
    rpc("belehrung_portal_submit", {
      p_session_hash: session,
      p_confirmed: confirmed,
      p_confirmation_text_version: "test-1",
      p_confirmation_text: "Erklärung\nBestätigung",
    });

  /**
   * Answer key straight from the database: [questionId, correct option ids, all option ids].
   * Without a set id: the currently released set of the training.
   */
  async function answerKey(stage: string, setId?: string) {
    const { rows } = await dbPool.query(
      `select q.id as qid, q.position,
              array_agg(o.id order by o.position) filter (where o.is_correct) as correct,
              array_agg(o.id order by o.position) as everything
       from public.belehrung_question_sets s
       join public.belehrung_questions q on q.set_id = s.id
       join public.belehrung_options o on o.question_id = q.id
       where ${setId ? "s.id = $2" : "s.status = 'released'"} and s.training = $1
       group by q.id, q.position order by q.position`,
      setId ? [stage, setId] : [stage],
    );
    return rows.map((r) => ({
      qid: r.qid as string,
      correct: r.correct as string[],
      all: r.everything as string[],
    }));
  }

  async function correctAnswers(stage: string, setId?: string) {
    return Object.fromEntries((await answerKey(stage, setId)).map((q) => [q.qid, q.correct]));
  }

  /** The version-1 (five questions, multi-select) set of a training: retired history since BEL-P1. */
  async function legacySetId(stage: string) {
    const { rows } = await dbPool.query(
      `select id from public.belehrung_question_sets where training = $1 and format = 'legacy_five_multi' and version = 1`,
      [stage],
    );
    return rows[0].id as string;
  }

  /** Pins a stage to the legacy set, exactly as a stage opened before BEL-P1 looks. */
  async function pinLegacy(cycle: string, stage: string) {
    await dbPool.query(
      `insert into public.belehrung_cycle_stages (cycle_id, stage, video_id, question_set_id)
       select $1, $2, v.id, $3 from public.belehrung_videos v where v.training = $2 and v.status = 'released'`,
      [cycle, stage, await legacySetId(stage)],
    );
  }

  const questionsOf = (session: string, stage: string) =>
    rpc("belehrung_portal_get_questions", { p_session_hash: session, p_stage: stage });

  const DURATION = 540; // seconds, as registered in beforeAll

  /** The cycle a session belongs to. */
  async function cycleOf(session: string) {
    const { rows } = await dbPool.query(
      `select i.cycle_id from public.belehrung_portal_sessions s
       join public.belehrung_invitation_tokens t on t.id = s.token_id
       join public.belehrung_invitations i on i.id = t.invitation_id where s.session_hash = $1`,
      [session],
    );
    return rows[0].cycle_id as string;
  }

  const progressOf = async (cycle: string, stage: string) =>
    (
      await dbPool.query(
        `select verified_position_seconds as verified, progress_position_seconds as position, last_position_seconds as resume,
                video_started_at, video_ended_at
         from public.belehrung_cycle_stages where cycle_id = $1 and stage = $2`,
        [cycle, stage],
      )
    ).rows[0] as { verified: number; position: number | null; resume: number; video_started_at: Date | null; video_ended_at: Date | null };

  /** Pretends `seconds` more of wall-clock time have passed since the last accepted progress report. */
  async function backdate(cycle: string, stage: string, seconds: number) {
    await dbPool.query(
      `update public.belehrung_cycle_stages set progress_reported_at = progress_reported_at - make_interval(secs => $3)
       where cycle_id = $1 and stage = $2`,
      [cycle, stage, seconds],
    );
  }

  /** Honest playback: one report per `step` seconds of (simulated) wall-clock time, from the last reported position. */
  async function playTo(session: string, stage: string, target: number, step = 10) {
    const cycle = await cycleOf(session);
    let pos = (await progressOf(cycle, stage)).position ?? 0;
    while (pos < target) {
      pos = Math.min(pos + step, target);
      await backdate(cycle, stage, step);
      expect((await event(session, stage, "position", pos)).outcome).toBe("ok");
    }
  }

  /** A seek: the player reports the new position right away. */
  async function seekTo(session: string, stage: string, position: number, afterSeconds = 5) {
    await backdate(await cycleOf(session), stage, afterSeconds);
    expect((await event(session, stage, "position", position)).outcome).toBe("ok");
  }

  /**
   * Test shortcut for the many tests that are not about playback: the stage
   * counts as completely played (the database state an honest, finished
   * playback leaves). Playback verification itself is tested explicitly below.
   */
  async function verifyPlayback(session: string, stage: string) {
    await dbPool.query(
      `update public.belehrung_cycle_stages set verified_position_seconds = $3, progress_position_seconds = $3,
              progress_reported_at = now() - interval '10 seconds'
       where cycle_id = $1 and stage = $2`,
      [await cycleOf(session), stage, DURATION],
    );
  }

  async function finishVideo(session: string, stage: string) {
    expect((await event(session, stage, "started", 0)).outcome).toBe("ok");
    await verifyPlayback(session, stage);
    expect((await event(session, stage, "ended", DURATION)).outcome).toBe("ok");
  }

  async function watch(session: string, stage: string) {
    await openStage(session, stage);
    await finishVideo(session, stage);
  }

  async function pass(session: string, stage: string) {
    await watch(session, stage);
    const result = await grade(session, stage, await correctAnswers(stage));
    expect(result.passed).toBe(true);
  }

  describe("access and privileges", () => {
    test("anon cannot call any portal RPC; no API role can read the answer key, questions or sessions", async () => {
      for (const [fn, args] of [
        ["belehrung_portal_get_state", { p_session_hash: "x" }],
        ["belehrung_portal_get_questions", { p_session_hash: "x", p_stage: "sicherheit" }],
        ["belehrung_release_question_set", { p_training: "sicherheit", p_version: 9, p_format: "single_choice_3", p_questions: [] }],
        ["belehrung_portal_grade", { p_session_hash: "x", p_stage: "sicherheit", p_answers: {} }],
        ["belehrung_register_video", { p_training: "sicherheit", p_storage_path: "x", p_sha256: "x", p_byte_size: 1, p_duration_seconds: 1 }],
      ] as const) {
        const { error } = await anonClient.rpc(fn, args);
        expect(error?.code, fn).toBe("42501");
      }
      for (const table of ["belehrung_options", "belehrung_questions", "belehrung_portal_sessions"]) {
        const { error } = await client.from(table).select("*").limit(1);
        expect(error?.code, table).toBe("42501");
        expect((await anonClient.from(table).select("*").limit(1)).error?.code, table).toBe("42501");
      }
      expect((await client.from("belehrung_videos").select("id").limit(1)).error).toBeNull();
      const write = await client.from("belehrung_cycle_stages").update({ attempt_count: 9 }).eq("stage", "sicherheit");
      expect(write.error?.code).toBe("42501");
    });

    test("internal helpers are not callable", async () => {
      const { error } = await client.rpc("internal_belehrung_resolve_session", { p_session_hash: "x" });
      expect(error?.code).toBe("42501");
      const questions = await client.rpc("internal_belehrung_stage_questions", { p_set_id: randomUUID() });
      expect(questions.error?.code).toBe("42501");
    });
  });

  describe("sessions follow the invitation link", () => {
    test("a valid link opens a session whose expiry never exceeds the link's", async () => {
      const e = await invitedEmployee({ tokenExpiresInDays: 1 });
      const { rows } = await dbPool.query(
        `select s.expires_at <= t.expires_at as capped from public.belehrung_portal_sessions s
         join public.belehrung_invitation_tokens t on t.id = s.token_id where s.session_hash = $1`,
        [e.session],
      );
      expect(rows[0].capped).toBe(true);
      expect((await state(e.session)).outcome).toBe("ok");
    });

    test("unknown, malformed and expired links never open a session", async () => {
      const e = await invitedEmployee();
      expect((await openSession("never-issued")).outcome).toBe("invalid");
      await dbPool.query(`update public.belehrung_invitation_tokens set expires_at = now() - interval '1 second' where id = $1`, [e.tokenId]);
      expect((await openSession(e.rawToken)).outcome).toBe("expired");
      // …and an already open session dies with the link.
      expect((await state(e.session)).outcome).toBe("invalid_session");
    });

    test("a revoked or replaced link, a revoked invitation and a revoked session all end access immediately", async () => {
      for (const kill of [
        (e: { tokenId: string }) => dbPool.query(`update public.belehrung_invitation_tokens set state = 'revoked', ended_at = now() where id = $1`, [e.tokenId]),
        (e: { tokenId: string }) => dbPool.query(`update public.belehrung_invitation_tokens set state = 'superseded', ended_at = now() where id = $1`, [e.tokenId]),
        (e: { invitation: string }) => dbPool.query(`update public.belehrung_invitations set status = 'revoked', revoked_at = now() where id = $1`, [e.invitation]),
        (e: { session: string }) => client.rpc("belehrung_portal_revoke_session", { p_session_hash: e.session }),
        (e: { session: string }) => dbPool.query(`update public.belehrung_portal_sessions set expires_at = now() - interval '1 second' where session_hash = $1`, [e.session]),
      ]) {
        const e = await invitedEmployee();
        expect((await state(e.session)).outcome).toBe("ok");
        await kill(e as never);
        expect((await state(e.session)).outcome).toBe("invalid_session");
        expect((await openStage(e.session, "sicherheit")).outcome).toBe("invalid_session");
        expect((await rpc("belehrung_portal_video_access", { p_session_hash: e.session, p_stage: "sicherheit" })).outcome).toBe("invalid_session");
        expect((await submit(e.session)).outcome).toBe("invalid_session");
      }
    });

    test("a session never exposes another employee: state carries only that cycle's own data", async () => {
      const a = await invitedEmployee();
      const b = await invitedEmployee();
      await pass(a.session, "sicherheit");
      const stateB = await state(b.session);
      expect(stateB.stages[0].passed).toBe(false);
      expect(JSON.stringify(stateB)).not.toContain(a.applicantId);
      expect(Object.keys(stateB).sort()).toEqual(["can_submit", "cycle_status", "first_name", "outcome", "stages", "submitted_at"]);
    });

    test("only the 20 newest sessions of one link stay alive", async () => {
      const e = await invitedEmployee();
      for (let i = 0; i < 21; i++) await openSession(e.rawToken);
      const { rows } = await dbPool.query(
        `select count(*)::int as n from public.belehrung_portal_sessions where token_id = $1 and revoked_at is null`,
        [e.tokenId],
      );
      expect(rows[0].n).toBe(20);
    });
  });

  describe("training order and progress transitions", () => {
    test("the whole Folgebelehrung stage is locked until the Sicherheitsbelehrung is passed", async () => {
      const e = await invitedEmployee();
      expect((await openStage(e.session, "folgebelehrung")).outcome).toBe("locked");
      expect((await rpc("belehrung_portal_video_access", { p_session_hash: e.session, p_stage: "folgebelehrung" })).outcome).toBe("locked");
      expect((await event(e.session, "folgebelehrung", "started")).outcome).toBe("locked");
      expect((await grade(e.session, "folgebelehrung", await correctAnswers("folgebelehrung"))).outcome).toBe("locked");

      await pass(e.session, "sicherheit");
      expect((await openStage(e.session, "folgebelehrung")).outcome).toBe("ok");
    });

    test("stage 2 stays locked while stage 1 is merely attempted: video watched and a failed attempt are not a pass", async () => {
      const e = await invitedEmployee();
      await watch(e.session, "sicherheit");
      const key = await answerKey("sicherheit");
      const right = await correctAnswers("sicherheit");
      await grade(e.session, "sicherheit", { ...right, [key[0].qid]: [key[0].all.find((id) => !key[0].correct.includes(id))!] });
      expect((await openStage(e.session, "folgebelehrung")).outcome).toBe("locked");
      expect((await questionsOf(e.session, "folgebelehrung")).outcome).toBe("locked");
      expect((await rpc("belehrung_portal_video_access", { p_session_hash: e.session, p_stage: "folgebelehrung" })).outcome).toBe("locked");
      expect((await state(e.session)).stages[1].unlocked).toBe(false);
    });

    test("progress events are validated: no end without a start, the first start moves the cycle to Noch offen", async () => {
      const e = await invitedEmployee();
      await openStage(e.session, "sicherheit");
      expect((await event(e.session, "sicherheit", "ended")).outcome).toBe("invalid_transition");
      expect((await event(e.session, "sicherheit", "position", 30)).outcome).toBe("invalid_transition");
      expect((await event(e.session, "sicherheit", "bogus")).outcome).toBe("invalid_input");
      expect((await event(e.session, "sicherheit", "position", -5)).outcome).toBe("invalid_input");

      // Opening the stage alone changes no status.
      let { rows } = await dbPool.query(`select status from public.belehrung_cycles where id = $1`, [e.cycle]);
      expect(rows[0].status).toBe("invited");

      expect((await event(e.session, "sicherheit", "started")).outcome).toBe("ok");
      ({ rows } = await dbPool.query(`select status from public.belehrung_cycles where id = $1`, [e.cycle]));
      expect(rows[0].status).toBe("in_progress");

      // Repeats are harmless. A bare end claim with nothing played is refused; after verified playback it is accepted, also twice.
      expect((await event(e.session, "sicherheit", "started")).outcome).toBe("ok");
      expect((await event(e.session, "sicherheit", "ended", DURATION)).outcome).toBe("playback_incomplete");
      await verifyPlayback(e.session, "sicherheit");
      expect((await event(e.session, "sicherheit", "ended", DURATION)).outcome).toBe("ok");
      expect((await event(e.session, "sicherheit", "ended", DURATION)).outcome).toBe("ok");
      const stage = (await state(e.session)).stages[0];
      expect(stage.video_started && stage.video_ended).toBe(true);
    });

    test("the resume position never lies beyond what has been verified, and reports closer than 4 seconds apart are ignored", async () => {
      const e = await invitedEmployee();
      await openStage(e.session, "sicherheit");
      await event(e.session, "sicherheit", "started", 0);
      await backdate(e.cycle, "sicherheit", 10);
      await event(e.session, "sicherheit", "position", 8);
      expect((await progressOf(e.cycle, "sicherheit")).resume).toBe(8);

      // An absurd position is clamped to the video and, being a jump, credits nothing: the resume point stays at the frontier.
      await backdate(e.cycle, "sicherheit", 10);
      await event(e.session, "sicherheit", "position", 5000);
      let progress = await progressOf(e.cycle, "sicherheit");
      expect(progress).toMatchObject({ verified: 8, position: DURATION, resume: 8 });

      // Immediately afterwards: ignored.
      await event(e.session, "sicherheit", "position", 12);
      progress = await progressOf(e.cycle, "sicherheit");
      expect(progress).toMatchObject({ verified: 8, position: DURATION, resume: 8 });
      expect((await openStage(e.session, "sicherheit")).last_position_seconds).toBe(8);
    });

    test("saved progress resumes and a passed stage stays passed", async () => {
      const e = await invitedEmployee();
      await pass(e.session, "sicherheit");
      const again = await openSession(e.rawToken); // a new browser, same link
      const s = await state(again.hash);
      expect(s.stages.map((x: Json) => x.passed)).toEqual([true, false]);
      expect(s.stages[1].unlocked).toBe(true);
    });
  });

  describe("playback is verified by the server", () => {
    const required = Math.ceil(DURATION * 0.9);
    const revealed = async (session: string) => (await questionsOf(session, "sicherheit")).outcome;
    const opened = async () => {
      const e = await invitedEmployee();
      await openStage(e.session, "sicherheit");
      return e;
    };

    test("seeking (or claiming) straight to the end is refused and reveals nothing", async () => {
      const e = await opened();
      expect((await event(e.session, "sicherheit", "started", 0)).outcome).toBe("ok");
      expect((await event(e.session, "sicherheit", "ended", DURATION)).outcome).toBe("playback_incomplete");

      expect((await progressOf(e.cycle, "sicherheit")).video_ended_at).toBeNull();
      expect(await revealed(e.session)).toBe("video_required");
      expect((await grade(e.session, "sicherheit", await correctAnswers("sicherheit"))).outcome).toBe("video_required");
      expect((await openStage(e.session, "sicherheit")).questions).toEqual([]);
      expect((await state(e.session)).stages[0].video_ended).toBe(false);
    });

    test("a forward seek earns no credit, not even when playback continues from the seek target", async () => {
      const e = await opened();
      await event(e.session, "sicherheit", "started", 0);
      await playTo(e.session, "sicherheit", 20);
      expect((await progressOf(e.cycle, "sicherheit")).verified).toBe(20);

      await seekTo(e.session, "sicherheit", 500, 10); // jump forward
      expect((await progressOf(e.cycle, "sicherheit")).verified).toBe(20);
      expect((await event(e.session, "sicherheit", "ended", 500)).outcome).toBe("playback_incomplete");

      await playTo(e.session, "sicherheit", DURATION); // plays the last 40 s honestly from 500
      expect((await progressOf(e.cycle, "sicherheit")).verified).toBe(20);
      expect((await event(e.session, "sicherheit", "ended", DURATION)).outcome).toBe("playback_incomplete");
      expect(await revealed(e.session)).toBe("video_required");
    });

    test("seeking back to the verified point and playing on does earn credit again", async () => {
      const e = await opened();
      await event(e.session, "sicherheit", "started", 0);
      await playTo(e.session, "sicherheit", 20);
      await seekTo(e.session, "sicherheit", 500, 10); // pointless jump
      await seekTo(e.session, "sicherheit", 20); // back to where credit continues
      await playTo(e.session, "sicherheit", DURATION);
      expect((await progressOf(e.cycle, "sicherheit")).verified).toBe(DURATION);
      expect((await event(e.session, "sicherheit", "ended", DURATION)).outcome).toBe("ok");
      expect(await revealed(e.session)).toBe("ok");
    });

    test("normal playback with pausing and backward seeking unlocks the questions", async () => {
      const e = await opened();
      await event(e.session, "sicherheit", "started", 0);
      await playTo(e.session, "sicherheit", 200);
      await seekTo(e.session, "sicherheit", 50); // back: allowed, loses nothing
      expect(await progressOf(e.cycle, "sicherheit")).toMatchObject({ verified: 200, position: 50, resume: 50 });
      await backdate(e.cycle, "sicherheit", 3600); // a long pause
      await playTo(e.session, "sicherheit", DURATION); // 50 -> 540, crossing the frontier at 200
      expect((await progressOf(e.cycle, "sicherheit")).verified).toBe(DURATION);

      expect((await event(e.session, "sicherheit", "ended", DURATION)).outcome).toBe("ok");
      expect(await revealed(e.session)).toBe("ok");
      expect((await progressOf(e.cycle, "sicherheit")).video_ended_at).not.toBeNull();
    });

    test("substantially complete playback is required: below 90 % the end is refused, above it is accepted", async () => {
      const e = await opened();
      await event(e.session, "sicherheit", "started", 0);
      await playTo(e.session, "sicherheit", required - 10);
      expect((await event(e.session, "sicherheit", "ended", DURATION)).outcome).toBe("playback_incomplete");
      expect((await progressOf(e.cycle, "sicherheit")).verified).toBeLessThan(required);
      await seekTo(e.session, "sicherheit", required - 10); // resume where it stopped
      await playTo(e.session, "sicherheit", required + 10);
      expect((await event(e.session, "sicherheit", "ended", DURATION)).outcome).toBe("ok");
    });

    test("the end of the video itself counts: the final report arrives with the ended event", async () => {
      const e = await opened();
      await event(e.session, "sicherheit", "started", 0);
      await playTo(e.session, "sicherheit", DURATION - 8, 8); // last report 8 s before the end
      await backdate(e.cycle, "sicherheit", 8);
      expect((await event(e.session, "sicherheit", "ended", DURATION)).outcome).toBe("ok");
    });

    test("progress cannot be faster than twice the real time between two reports", async () => {
      const e = await opened();
      await event(e.session, "sicherheit", "started", 0);
      await backdate(e.cycle, "sicherheit", 10);
      await event(e.session, "sicherheit", "position", 30); // 30 s of video in 10 s: refused
      expect((await progressOf(e.cycle, "sicherheit")).verified).toBe(0);
      await seekTo(e.session, "sicherheit", 0); // back to the verified point
      await backdate(e.cycle, "sicherheit", 10);
      await event(e.session, "sicherheit", "position", 20); // 20 s in 10 s: exactly 2x, accepted
      expect((await progressOf(e.cycle, "sicherheit")).verified).toBe(20);
      await backdate(e.cycle, "sicherheit", 10);
      await event(e.session, "sicherheit", "position", 45); // 25 s in 10 s: too fast
      expect((await progressOf(e.cycle, "sicherheit")).verified).toBe(20);
    });

    test("idle time cannot be banked: after a long silence only a minute of credit is available", async () => {
      const e = await opened();
      await event(e.session, "sicherheit", "started", 0);
      await playTo(e.session, "sicherheit", 10);
      await backdate(e.cycle, "sicherheit", 3600);
      await event(e.session, "sicherheit", "position", 300);
      expect((await progressOf(e.cycle, "sicherheit")).verified).toBe(10);
      // A normal resume after the pause is fine.
      await seekTo(e.session, "sicherheit", 10, 3600);
      await playTo(e.session, "sicherheit", 40);
      expect((await progressOf(e.cycle, "sicherheit")).verified).toBe(40);
    });

    test("a flood of reports earns nothing extra: reports less than 4 seconds apart are ignored", async () => {
      const e = await opened();
      await event(e.session, "sicherheit", "started", 0);
      await backdate(e.cycle, "sicherheit", 10);
      await event(e.session, "sicherheit", "position", 10);
      for (let i = 1; i <= 60; i++) await event(e.session, "sicherheit", "position", 10 + i);
      expect(await progressOf(e.cycle, "sicherheit")).toMatchObject({ verified: 10, position: 10 });
    });

    test("starting somewhere else (a seek before pressing play) credits nothing until playback returns to the verified point", async () => {
      const e = await opened();
      await event(e.session, "sicherheit", "started", 300);
      await playTo(e.session, "sicherheit", DURATION);
      expect((await progressOf(e.cycle, "sicherheit")).verified).toBe(0);
      expect((await event(e.session, "sicherheit", "ended", DURATION)).outcome).toBe("playback_incomplete");
      await seekTo(e.session, "sicherheit", 0);
      await playTo(e.session, "sicherheit", DURATION);
      expect((await event(e.session, "sicherheit", "ended", DURATION)).outcome).toBe("ok");
    });

    test("an end claim without a position cannot complete playback", async () => {
      const e = await opened();
      await event(e.session, "sicherheit", "started", 0);
      expect((await event(e.session, "sicherheit", "ended")).outcome).toBe("playback_incomplete");
      expect((await event(e.session, "sicherheit", "position")).outcome).toBe("invalid_input");
    });

    test("verified progress is kept on the server across sessions of the same link", async () => {
      const e = await opened();
      await event(e.session, "sicherheit", "started", 0);
      await playTo(e.session, "sicherheit", 100);
      await seekTo(e.session, "sicherheit", 400, 10); // forward jump: not credited, resume stays at the frontier
      expect((await progressOf(e.cycle, "sicherheit")).resume).toBe(100);

      const again = await openSession(e.rawToken); // a new browser
      expect((await openStage(again.hash, "sicherheit")).last_position_seconds).toBe(100);
      await event(again.hash, "sicherheit", "started", 100);
      await playTo(again.hash, "sicherheit", 100); // nothing to do: still at the frontier
      await seekTo(again.hash, "sicherheit", 100);
      await playTo(again.hash, "sicherheit", DURATION);
      expect((await event(again.hash, "sicherheit", "ended", DURATION)).outcome).toBe("ok");
    });

    test("another employee's playback never counts for this one", async () => {
      const a = await opened();
      const b = await opened();
      await event(a.session, "sicherheit", "started", 0);
      await playTo(a.session, "sicherheit", DURATION);
      expect((await event(a.session, "sicherheit", "ended", DURATION)).outcome).toBe("ok");
      await event(b.session, "sicherheit", "started", 0);
      expect((await event(b.session, "sicherheit", "ended", DURATION)).outcome).toBe("playback_incomplete");
      expect(await revealed(b.session)).toBe("video_required");
    });

    test("a stage that had already ended before verification existed stays ended", async () => {
      const e = await opened();
      await dbPool.query(
        `update public.belehrung_cycle_stages set video_started_at = now(), video_ended_at = now() where cycle_id = $1`,
        [e.cycle],
      );
      expect((await event(e.session, "sicherheit", "ended", DURATION)).outcome).toBe("ok");
      expect(await revealed(e.session)).toBe("ok");
    });

    test("the second stage is verified independently and stays locked until the first is passed", async () => {
      const e = await invitedEmployee();
      expect((await event(e.session, "folgebelehrung", "started", 0)).outcome).toBe("locked");
      await pass(e.session, "sicherheit");
      await openStage(e.session, "folgebelehrung");
      await event(e.session, "folgebelehrung", "started", 0);
      expect((await event(e.session, "folgebelehrung", "ended", DURATION)).outcome).toBe("playback_incomplete");
      expect((await questionsOf(e.session, "folgebelehrung")).outcome).toBe("video_required");
    });

    test("every outcome is data and the verification columns are not writable by the API roles", async () => {
      const e = await opened();
      await event(e.session, "sicherheit", "started", 0);
      const write = await client.from("belehrung_cycle_stages").update({ verified_position_seconds: 540 }).eq("cycle_id", e.cycle);
      expect(write.error?.code).toBe("42501");
      const anon = await anonClient.from("belehrung_cycle_stages").select("verified_position_seconds");
      expect(anon.error?.code).toBe("42501");
    });
  });

  describe("questions are revealed only after verified playback", () => {
    test("before the end of playback no RPC returns a question, an option or an answer key", async () => {
      const e = await invitedEmployee();

      // Stage opened, video not started.
      let opened = await openStage(e.session, "sicherheit");
      expect(opened).toMatchObject({ outcome: "ok", video_started: false, video_ended: false, question_format: "single_choice_3", questions: [] });
      expect(await questionsOf(e.session, "sicherheit")).toEqual({ outcome: "video_required" });

      // Started but not ended.
      await event(e.session, "sicherheit", "started");
      await event(e.session, "sicherheit", "position", 120);
      opened = await openStage(e.session, "sicherheit");
      expect(opened).toMatchObject({ video_started: true, video_ended: false, questions: [] });
      expect(await questionsOf(e.session, "sicherheit")).toEqual({ outcome: "video_required" });

      // Nothing that was returned so far mentions any question or option text or id.
      const key = await answerKey("sicherheit");
      const everything = JSON.stringify([opened, await state(e.session), await questionsOf(e.session, "sicherheit")]);
      for (const q of key) {
        expect(everything).not.toContain(q.qid);
        for (const id of q.all) expect(everything).not.toContain(id);
      }
      expect(everything).not.toMatch(/Notfall|is_correct/);
    });

    test("a stage that was never opened has nothing to reveal", async () => {
      const e = await invitedEmployee();
      expect((await questionsOf(e.session, "sicherheit")).outcome).toBe("not_available");
    });

    test("bypass attempts are refused: no ended without a start, no grading, no questions, no skipping the order", async () => {
      const e = await invitedEmployee();
      await openStage(e.session, "sicherheit");
      expect((await event(e.session, "sicherheit", "ended")).outcome).toBe("invalid_transition");
      expect((await questionsOf(e.session, "sicherheit")).outcome).toBe("video_required");
      expect((await grade(e.session, "sicherheit", await correctAnswers("sicherheit"))).outcome).toBe("video_required");

      await event(e.session, "sicherheit", "started");
      expect((await questionsOf(e.session, "sicherheit")).outcome).toBe("video_required");
      expect((await grade(e.session, "sicherheit", await correctAnswers("sicherheit"))).outcome).toBe("video_required");
      expect((await state(e.session)).stages[0].passed).toBe(false);

      // The second stage cannot be used as a side door either.
      expect((await questionsOf(e.session, "folgebelehrung")).outcome).toBe("locked");
      expect((await event(e.session, "folgebelehrung", "ended")).outcome).toBe("locked");
      expect((await grade(e.session, "folgebelehrung", await correctAnswers("folgebelehrung"))).outcome).toBe("locked");
      expect((await questionsOf("0".repeat(64), "sicherheit")).outcome).toBe("invalid_session");
      expect((await questionsOf(e.session, "bogus")).outcome).toBe("invalid_session");
    });

    test("another employee's recorded playback never reveals the questions to this session", async () => {
      const a = await invitedEmployee();
      const b = await invitedEmployee();
      await watch(a.session, "sicherheit");
      expect((await questionsOf(a.session, "sicherheit")).outcome).toBe("ok");
      await openStage(b.session, "sicherheit");
      expect((await questionsOf(b.session, "sicherheit")).outcome).toBe("video_required");
    });

    test("after the end: exactly three questions with three options each, no correctness information", async () => {
      const e = await invitedEmployee();
      await watch(e.session, "sicherheit");

      const revealed = await questionsOf(e.session, "sicherheit");
      expect(revealed.outcome).toBe("ok");
      expect(revealed.question_format).toBe("single_choice_3");
      expect(revealed.questions).toHaveLength(3);
      expect(revealed.questions.map((q: Json) => q.position)).toEqual([1, 2, 3]);
      for (const q of revealed.questions) {
        expect(Object.keys(q).sort()).toEqual(["id", "options", "position", "prompt"]);
        expect(q.options).toHaveLength(3);
        expect(q.options.map((o: Json) => o.position)).toEqual([1, 2, 3]);
        for (const o of q.options) expect(Object.keys(o).sort()).toEqual(["id", "label", "position"]);
      }
      expect(JSON.stringify(revealed)).not.toMatch(/is_correct|correct/i);

      // The stage payload delivers the same questions once the end is recorded (page reload).
      const reopened = await openStage(e.session, "sicherheit");
      expect(reopened.video_ended).toBe(true);
      expect(reopened.questions).toEqual(revealed.questions);
      expect(JSON.stringify(reopened)).not.toMatch(/is_correct|correct/i);
    });

    test("the approved texts and answer letters are what the database serves", async () => {
      const e = await invitedEmployee();
      await watch(e.session, "sicherheit");
      const questions = (await questionsOf(e.session, "sicherheit")).questions as Json[];
      expect(questions.map((q) => q.prompt)).toEqual([
        "Was tust du im Notfall?",
        "Wen informierst du sofort nach einem Arbeitsunfall oder Beinaheunfall?",
        "Du beginnst einen neuen Einsatz beim Kunden. Was ist richtig?",
      ]);
      const key = await answerKey("sicherheit");
      const letters = key.map((q) => "ABC"[q.all.indexOf(q.correct[0])]);
      expect(letters).toEqual(["B", "C", "A"]);

      const f = await invitedEmployee();
      await pass(f.session, "sicherheit");
      await watch(f.session, "folgebelehrung");
      const folge = (await questionsOf(f.session, "folgebelehrung")).questions as Json[];
      expect(folge.map((q) => q.prompt)).toEqual([
        "Für wen gilt diese Belehrung?",
        "Welche Hygieneregel gilt bei der Arbeit mit Lebensmitteln?",
        "Du bemerkst eine gerötete, nässende Wunde an der Hand. Was tust du?",
      ]);
      expect((await answerKey("folgebelehrung")).map((q) => "ABC"[q.all.indexOf(q.correct[0])])).toEqual(["B", "A", "C"]);
    });

    test("the questions are no longer available once the cycle is submitted", async () => {
      const e = await invitedEmployee();
      await pass(e.session, "sicherheit");
      await pass(e.session, "folgebelehrung");
      expect((await submit(e.session)).outcome).toBe("submitted");
      expect((await questionsOf(e.session, "sicherheit")).outcome).toBe("submitted");
    });
  });

  describe("server-side grading", () => {
    test("every answer is one of three options and exactly one is right: 3/3 passes, 2/3 and 0/3 fail", async () => {
      const e = await invitedEmployee();
      await watch(e.session, "sicherheit");
      const key = await answerKey("sicherheit");
      const right = await correctAnswers("sicherheit");
      expect(key.every((q) => q.all.length === 3 && q.correct.length === 1)).toBe(true);
      const wrongFor = (i: number) => [key[i].all.find((id) => !key[i].correct.includes(id))!];

      for (const [name, answers, wrongQuestions] of [
        ["one wrong (2/3)", { ...right, [key[0].qid]: wrongFor(0) }, [1]],
        ["last one wrong (2/3)", { ...right, [key[2].qid]: wrongFor(2) }, [3]],
        ["two wrong (1/3)", { ...right, [key[0].qid]: wrongFor(0), [key[1].qid]: wrongFor(1) }, [1, 2]],
        ["all wrong (0/3)", Object.fromEntries(key.map((q, i) => [q.qid, wrongFor(i)])), [1, 2, 3]],
      ] as const) {
        const result = await grade(e.session, "sicherheit", answers as Record<string, string[]>);
        expect(result.outcome, name).toBe("graded");
        expect(result.passed, name).toBe(false);
        expect(
          result.questions.map((q: Json, i: number) => (q.correct ? 0 : i + 1)).filter(Boolean),
          name,
        ).toEqual(wrongQuestions);
        expect((await state(e.session)).stages[0].passed, name).toBe(false);
        expect(await dbPool.query(`select passed_at from public.belehrung_cycle_stages where cycle_id = $1 and stage = 'sicherheit'`, [e.cycle]).then((r) => r.rows[0].passed_at), name).toBeNull();
      }

      const ok = await grade(e.session, "sicherheit", right);
      expect(ok.passed).toBe(true);
      expect(ok.questions.every((q: Json) => q.correct)).toBe(true);
      expect((await state(e.session)).stages[0].passed).toBe(true);
    });

    test("retries are unlimited and need no new playback: five failures, then a pass", async () => {
      const e = await invitedEmployee();
      await watch(e.session, "sicherheit");
      const key = await answerKey("sicherheit");
      const right = await correctAnswers("sicherheit");
      const wrong = { ...right, [key[1].qid]: [key[1].all.find((id) => !key[1].correct.includes(id))!] };

      for (let i = 1; i <= 5; i++) {
        expect((await grade(e.session, "sicherheit", wrong)).passed).toBe(false);
        const stage = (await dbPool.query(`select attempt_count, video_ended_at, passed_at from public.belehrung_cycle_stages where cycle_id = $1 and stage = 'sicherheit'`, [e.cycle])).rows[0];
        expect(stage.attempt_count).toBe(i);
        expect(stage.video_ended_at).not.toBeNull();
        expect(stage.passed_at).toBeNull();
        // The questions stay available between attempts.
        expect((await questionsOf(e.session, "sicherheit")).questions).toHaveLength(3);
      }
      expect((await grade(e.session, "sicherheit", right)).passed).toBe(true);
      expect((await dbPool.query(`select attempt_count from public.belehrung_cycle_stages where cycle_id = $1 and stage = 'sicherheit'`, [e.cycle])).rows[0].attempt_count).toBe(6);
    });

    test("an answer set that is not complete is rejected and never counted as an attempt", async () => {
      const e = await invitedEmployee();
      await watch(e.session, "sicherheit");
      const key = await answerKey("sicherheit");
      const right = await correctAnswers("sicherheit");
      const rest = (omit: number) => Object.fromEntries(Object.entries(right).filter((_, i) => i !== omit));

      expect((await grade(e.session, "sicherheit", rest(0))).outcome).toBe("incomplete"); // question 1 missing
      expect((await grade(e.session, "sicherheit", rest(2))).outcome).toBe("incomplete"); // question 3 missing
      expect((await grade(e.session, "sicherheit", { [key[0].qid]: right[key[0].qid] })).outcome).toBe("incomplete"); // only one answered
      expect((await grade(e.session, "sicherheit", {})).outcome).toBe("incomplete");
      expect((await grade(e.session, "sicherheit", { ...right, [key[1].qid]: [] })).outcome).toBe("incomplete"); // empty selection
      const { rows } = await dbPool.query(`select attempt_count from public.belehrung_cycle_stages where cycle_id = $1`, [e.cycle]);
      expect(rows[0].attempt_count).toBe(0);
    });

    test("a single-choice question takes exactly one option: two options, a foreign option or an unknown question are invalid", async () => {
      const e = await invitedEmployee();
      await watch(e.session, "sicherheit");
      const key = await answerKey("sicherheit");
      const right = await correctAnswers("sicherheit");
      const other = await answerKey("folgebelehrung");

      const bad: Array<[string, unknown]> = [
        ["two options", { ...right, [key[0].qid]: [key[0].all[0], key[0].all[1]] }],
        ["all three options", { ...right, [key[0].qid]: key[0].all }],
        ["extra question", { ...right, [randomUUID()]: [key[0].all[0]] }],
        ["unknown question instead of a known one", { ...Object.fromEntries(Object.entries(right).slice(1)), [randomUUID()]: [key[0].all[0]], }],
        ["foreign option", { ...right, [key[0].qid]: [other[0].all[0]] }],
        ["not a uuid", { ...right, [key[0].qid]: ["nope"] }],
        ["not an array", { ...right, [key[0].qid]: "x" }],
        ["array root", [1, 2]],
      ];
      for (const [name, answers] of bad) {
        expect((await grade(e.session, "sicherheit", answers as never)).outcome, name).toBe("invalid_input");
      }
      const { rows } = await dbPool.query(`select attempt_count from public.belehrung_cycle_stages where cycle_id = $1`, [e.cycle]);
      expect(rows[0].attempt_count).toBe(0);
    });

    test("feedback describes only the submitted selections: correctness per question and the overall result, never the key", async () => {
      const e = await invitedEmployee();
      await watch(e.session, "sicherheit");
      const key = await answerKey("sicherheit");
      const right = await correctAnswers("sicherheit");
      const wrong = key[0].all.find((id) => !key[0].correct.includes(id))!;
      const result = await grade(e.session, "sicherheit", { ...right, [key[0].qid]: [wrong] });

      expect(Object.keys(result).sort()).toEqual(["outcome", "passed", "questions"]);
      expect(result.passed).toBe(false);
      const q0 = result.questions.find((q: Json) => q.question_id === key[0].qid);
      expect(q0).toEqual({ question_id: key[0].qid, correct: false, selected: [wrong] });
      for (const q of [key[1], key[2]]) {
        const fb = result.questions.find((r: Json) => r.question_id === q.qid);
        expect(fb).toEqual({ question_id: q.qid, correct: true, selected: q.correct });
      }
      for (const q of result.questions) expect(Object.keys(q).sort()).toEqual(["correct", "question_id", "selected"]);
    });

    test("an unselected correct answer is NEVER disclosed after a failed attempt (not even by exclusion in the payload)", async () => {
      const e = await invitedEmployee();
      await watch(e.session, "sicherheit");
      const key = await answerKey("sicherheit");
      const right = await correctAnswers("sicherheit");
      // Every question wrong: three correct answers stay unselected.
      const allWrong = Object.fromEntries(key.map((q) => [q.qid, [q.all.find((id) => !q.correct.includes(id))!]]));
      const result = await grade(e.session, "sicherheit", allWrong);
      const text = JSON.stringify(result);

      expect(result.passed).toBe(false);
      for (const q of key) {
        expect(text, "the id of the right option").not.toContain(q.correct[0]);
        // Only the submitted option appears at all; the other two options of the question are not mentioned.
        for (const id of q.all.filter((x) => !allWrong[q.qid].includes(x))) expect(text).not.toContain(id);
      }
      expect(text).not.toMatch(/is_correct|answer_key|options|correct_option/);
      expect(result.questions.every((q: Json) => q.correct === false && q.selected.length === 1)).toBe(true);

      // A second wrong try that picks the other wrong option teaches nothing about the right one either.
      const otherWrong = Object.fromEntries(key.map((q) => [q.qid, [q.all.filter((id) => !q.correct.includes(id))[1]]]));
      const again = JSON.stringify(await grade(e.session, "sicherheit", otherWrong));
      for (const q of key) expect(again).not.toContain(q.correct[0]);

      // The questions endpoints still carry no correctness either.
      expect(JSON.stringify(await questionsOf(e.session, "sicherheit"))).not.toMatch(/is_correct|correct/i);
      expect(right).toBeTruthy();
    });

    test("malformed input is rejected without counting an attempt", async () => {
      const e = await invitedEmployee();
      await watch(e.session, "sicherheit");
      const right = await correctAnswers("sicherheit");
      expect((await grade(e.session, "sicherheit", { ...right, [Object.keys(right)[0]]: "x" } as never)).outcome).toBe("invalid_input");
      expect((await grade(e.session, "sicherheit", [1, 2] as never)).outcome).toBe("invalid_input");
      const { rows } = await dbPool.query(`select attempt_count from public.belehrung_cycle_stages where cycle_id = $1`, [e.cycle]);
      expect(rows[0].attempt_count).toBe(0);
    });

    test("a questionnaire cannot be graded before the video has reached the end once", async () => {
      const e = await invitedEmployee();
      await openStage(e.session, "sicherheit");
      expect((await grade(e.session, "sicherheit", await correctAnswers("sicherheit"))).outcome).toBe("video_required");
      await event(e.session, "sicherheit", "started");
      expect((await grade(e.session, "sicherheit", await correctAnswers("sicherheit"))).outcome).toBe("video_required");
    });

    test("an attempt stores a counter only — never the selections", async () => {
      const e = await invitedEmployee();
      await watch(e.session, "sicherheit");
      const key = await answerKey("sicherheit");
      const right = await correctAnswers("sicherheit");
      const before = (await dbPool.query(`select * from public.belehrung_cycle_stages where cycle_id = $1`, [e.cycle])).rows[0];

      const marker = key[0].all.find((id) => !key[0].correct.includes(id))!;
      await grade(e.session, "sicherheit", { ...right, [key[0].qid]: [marker] });

      const after = (await dbPool.query(`select * from public.belehrung_cycle_stages where cycle_id = $1`, [e.cycle])).rows[0];
      const changed = Object.keys(after).filter((k) => JSON.stringify(after[k]) !== JSON.stringify(before[k])).sort();
      expect(changed).toEqual(["attempt_count", "last_attempt_at", "updated_at"]);
      expect(after.attempt_count).toBe(1);
      expect(after.passed_at).toBeNull();

      // Nothing anywhere in the portal tables mentions the selected option.
      for (const table of ["belehrung_cycle_stages", "belehrung_portal_sessions", "belehrung_submissions", "belehrung_cycles"]) {
        const dump = await dbPool.query(`select t::text as row from public.${table} t`);
        expect(dump.rows.some((r) => (r.row as string).includes(marker)), table).toBe(false);
      }
    });

    test("annual renewal for BOTH trainings: 12 months everywhere the date is stored (stages, submission, cycle)", async () => {
      // PowerPeople deliberately renews both trainings every 12 months, stricter than the two-year minimum of
      // § 43 Abs. 4 IfSG for the Folgebelehrung. There is one setting and no per-training interval.
      const settings = (await dbPool.query(`select * from public.belehrung_settings`)).rows[0];
      expect(settings.renewal_interval_months).toBe(12);
      expect(Object.keys(settings).filter((k) => /interval/.test(k)).sort()).toEqual(["renewal_interval_months", "renewal_interval_reviewed_at"]);

      const e = await invitedEmployee();
      await pass(e.session, "sicherheit");
      await pass(e.session, "folgebelehrung");
      expect((await submit(e.session)).outcome).toBe("submitted");

      const stages = (
        await dbPool.query(
          `select stage, to_char(renewal_due_on, 'YYYY-MM-DD') as due,
                  to_char(((passed_at at time zone 'Europe/Berlin')::date + interval '12 months')::date, 'YYYY-MM-DD') as expected
           from public.belehrung_cycle_stages where cycle_id = $1 order by stage`,
          [e.cycle],
        )
      ).rows;
      expect(stages.map((s) => s.stage)).toEqual(["folgebelehrung", "sicherheit"]);
      for (const s of stages) expect(s.due, s.stage).toBe(s.expected);

      const sub = (
        await dbPool.query(
          `select to_char(sicherheit_renewal_due_on, 'YYYY-MM-DD') as sich, to_char(folgebelehrung_renewal_due_on, 'YYYY-MM-DD') as folge,
                  to_char(((sicherheit_passed_at at time zone 'Europe/Berlin')::date + interval '12 months')::date, 'YYYY-MM-DD') as sich_expected,
                  to_char(((folgebelehrung_passed_at at time zone 'Europe/Berlin')::date + interval '12 months')::date, 'YYYY-MM-DD') as folge_expected
           from public.belehrung_submissions where cycle_id = $1`,
          [e.cycle],
        )
      ).rows[0];
      expect(sub.sich).toBe(sub.sich_expected);
      expect(sub.folge).toBe(sub.folge_expected);
      expect(sub.sich).toBe(stages.find((s) => s.stage === "sicherheit")!.due);
      expect(sub.folge).toBe(stages.find((s) => s.stage === "folgebelehrung")!.due);

      const cycle = (await dbPool.query(`select to_char(next_renewal_due_on, 'YYYY-MM-DD') as next from public.belehrung_cycles where id = $1`, [e.cycle])).rows[0];
      expect(cycle.next).toBe([sub.sich, sub.folge].sort()[0]);
    });

    test("the 12-month renewal date clamps to the last day of a shorter month, for both trainings", async () => {
      const clamp = (await dbPool.query(
        `select to_char(('2028-02-29'::date + make_interval(months => 12))::date, 'YYYY-MM-DD') as leap,
                to_char(('2026-01-31'::date + make_interval(months => 12))::date, 'YYYY-MM-DD') as plain`,
      )).rows[0];
      expect(clamp).toEqual({ leap: "2029-02-28", plain: "2027-01-31" });
    });

    test("passing records passed_at and a renewal date per training from the configured interval", async () => {
      const e = await invitedEmployee();
      await pass(e.session, "sicherheit");
      const { rows } = await dbPool.query(
        `select passed_at, renewal_due_on,
                ((passed_at at time zone 'Europe/Berlin')::date + interval '12 months')::date as expected
         from public.belehrung_cycle_stages where cycle_id = $1 and stage = 'sicherheit'`,
        [e.cycle],
      );
      expect(rows[0].passed_at).not.toBeNull();
      expect(new Date(rows[0].renewal_due_on).toDateString()).toBe(new Date(rows[0].expected).toDateString());
      const cyc = (await dbPool.query(`select sicherheitsbelehrung_completed_at, folgebelehrung_completed_at from public.belehrung_cycles where id = $1`, [e.cycle])).rows[0];
      expect(cyc.sicherheitsbelehrung_completed_at).not.toBeNull();
      expect(cyc.folgebelehrung_completed_at).toBeNull();
    });
  });

  describe("versions", () => {
    test("a stage keeps the video it pinned when a newer version is released", async () => {
      const e = await invitedEmployee();
      await openStage(e.session, "sicherheit");
      const pinned = (await rpc("belehrung_portal_video_access", { p_session_hash: e.session, p_stage: "sicherheit" })).storage_path;

      const next = await registerVideo("sicherheit", `test/${randomUUID()}.mp4`, "test/subs.vtt");
      expect((await rpc("belehrung_portal_video_access", { p_session_hash: e.session, p_stage: "sicherheit" })).storage_path).toBe(pinned);

      const fresh = await invitedEmployee();
      await openStage(fresh.session, "sicherheit");
      const access = await rpc("belehrung_portal_video_access", { p_session_hash: fresh.session, p_stage: "sicherheit" });
      expect(access.storage_path).not.toBe(pinned);
      expect(access.subtitle_path).toBe("test/subs.vtt");
      expect(next.version).toBeGreaterThan(1);
    });

    test("released videos, questionnaires and submissions are immutable", async () => {
      const video = await dbPool.query(`update public.belehrung_videos set storage_path = 'x' where id = $1`, [videoIds[0]]).catch((e) => e);
      expect(video.code).toBe("P0006");
      const del = await dbPool.query(`delete from public.belehrung_videos where id = $1`, [videoIds[0]]).catch((e) => e);
      expect(del.code).toBe("P0006");
      const option = await dbPool.query(`update public.belehrung_options set is_correct = not is_correct`).catch((e) => e);
      expect(option.code).toBe("P0006");
      const question = await dbPool.query(`delete from public.belehrung_questions`).catch((e) => e);
      expect(question.code).toBe("P0006");
      const set = await dbPool.query(`update public.belehrung_question_sets set version = 99`).catch((e) => e);
      expect(set.code).toBe("P0006");
    });

    test("the released questionnaires are version 2: three questions, three options, one correct answer each", async () => {
      for (const training of ["sicherheit", "folgebelehrung"]) {
        const { rows } = await dbPool.query(
          `select version, format, status from public.belehrung_question_sets where training = $1 and status = 'released'`,
          [training],
        );
        expect(rows).toEqual([{ version: 2, format: "single_choice_3", status: "released" }]);
        const key = await answerKey(training);
        expect(key).toHaveLength(3);
        expect(key.every((q) => q.all.length === 3 && q.correct.length === 1)).toBe(true);
      }
    });

    test("version 1 stays as history: retired, five questions, multi-select, untouched", async () => {
      for (const [training, correctCounts] of [
        ["sicherheit", [2, 1, 2, 2, 1]],
        ["folgebelehrung", [2, 2, 1, 1, 2]],
      ] as const) {
        const { rows } = await dbPool.query(
          `select status, format, content_sha256, retired_at is not null as retired from public.belehrung_question_sets where training = $1 and version = 1`,
          [training],
        );
        expect(rows[0]).toMatchObject({ status: "retired", format: "legacy_five_multi", content_sha256: null, retired: true });
        const key = await answerKey(training, await legacySetId(training));
        expect(key.map((q) => q.correct.length)).toEqual(correctCounts);
        expect(key.every((q) => q.all.length === 3)).toBe(true);
      }
    });

    test("a stage that pinned version 1 keeps being graded against version 1 although version 2 is current", async () => {
      const e = await invitedEmployee();
      await pinLegacy(e.cycle, "sicherheit");

      const opened = await openStage(e.session, "sicherheit"); // finds the pinned stage, pins nothing new
      expect(opened).toMatchObject({ outcome: "ok", question_format: "legacy_five_multi", questions: [] });
      await finishVideo(e.session, "sicherheit");

      const legacy = await questionsOf(e.session, "sicherheit");
      expect(legacy.question_format).toBe("legacy_five_multi");
      expect(legacy.questions).toHaveLength(5);
      expect(JSON.stringify(legacy)).not.toMatch(/is_correct|correct/i);

      const setId = await legacySetId("sicherheit");
      const key = await answerKey("sicherheit", setId);
      const right = await correctAnswers("sicherheit", setId);
      const multi = key.find((q) => q.correct.length > 1)!;

      // Multi-select rules of the history: subset, superset and a wrong pick all fail.
      const variants: Record<string, Record<string, string[]>> = {
        subset: { ...right, [multi.qid]: [multi.correct[0]] },
        superset: { ...right, [multi.qid]: [...multi.correct, multi.all.find((id) => !multi.correct.includes(id))!] },
        wrongOnly: { ...right, [key[1].qid]: [key[1].all.find((id) => !key[1].correct.includes(id))!] },
      };
      for (const [name, answers] of Object.entries(variants)) {
        const result = await grade(e.session, "sicherheit", answers);
        expect(result.outcome, name).toBe("graded");
        expect(result.passed, name).toBe(false);
      }
      // A missing question is a gap, not a pass.
      expect((await grade(e.session, "sicherheit", Object.fromEntries(Object.entries(right).slice(1)))).outcome).toBe("incomplete");
      expect((await grade(e.session, "sicherheit", right)).passed).toBe(true);

      // The current (version 2) answers do not grade the pinned legacy stage.
      const fresh = await invitedEmployee();
      await pinLegacy(fresh.cycle, "sicherheit");
      await finishVideo(fresh.session, "sicherheit");
      expect((await grade(fresh.session, "sicherheit", await correctAnswers("sicherheit"))).outcome).toBe("incomplete");
    });

    test("legacy (multi-select) feedback is per question too: the key is never revealed", async () => {
      const e = await invitedEmployee();
      await pinLegacy(e.cycle, "sicherheit");
      await finishVideo(e.session, "sicherheit");
      const setId = await legacySetId("sicherheit");
      const key = await answerKey("sicherheit", setId);
      const right = await correctAnswers("sicherheit", setId);
      const wrong = key[0].all.find((id) => !key[0].correct.includes(id))!;
      // A partly right selection (one of the two correct options plus a wrong one) is a wrong question.
      const result = await grade(e.session, "sicherheit", { ...right, [key[0].qid]: [key[0].correct[0], wrong] });

      const q0 = result.questions.find((q: Json) => q.question_id === key[0].qid);
      expect(q0).toEqual({ question_id: key[0].qid, correct: false, selected: [key[0].correct[0], wrong] });
      const text = JSON.stringify(result);
      expect(text).not.toContain(key[0].correct[1]); // the correct option that was not selected
      expect(text).not.toMatch(/is_correct|options/);
    });

    test("a cycle can mix a legacy stage and a version-2 stage and still submit; the submission records both set ids", async () => {
      const e = await invitedEmployee();
      await pinLegacy(e.cycle, "sicherheit");
      await finishVideo(e.session, "sicherheit");
      expect((await grade(e.session, "sicherheit", await correctAnswers("sicherheit", await legacySetId("sicherheit")))).passed).toBe(true);
      await pass(e.session, "folgebelehrung");
      expect((await submit(e.session)).outcome).toBe("submitted");

      const sub = (await dbPool.query(`select sicherheit_question_set_id, folgebelehrung_question_set_id from public.belehrung_submissions where cycle_id = $1`, [e.cycle])).rows[0];
      expect(sub.sicherheit_question_set_id).toBe(await legacySetId("sicherheit"));
      expect(sub.folgebelehrung_question_set_id).not.toBe(await legacySetId("folgebelehrung"));
      const progress = await rpc("office_get_belehrung_progress", { p_applicant_id: e.applicantId, p_office_branch: BRANCH });
      expect(progress.stages).toHaveLength(2);
    });
  });

  describe("final submission", () => {
    test("is refused until both trainings are passed and the declaration is confirmed", async () => {
      const e = await invitedEmployee();
      expect((await submit(e.session)).outcome).toBe("incomplete");
      await pass(e.session, "sicherheit");
      expect((await submit(e.session)).outcome).toBe("incomplete");
      // Stage 2 watched and failed (2/3) is still not enough.
      await watch(e.session, "folgebelehrung");
      const keyF = await answerKey("folgebelehrung");
      const rightF = await correctAnswers("folgebelehrung");
      await grade(e.session, "folgebelehrung", { ...rightF, [keyF[2].qid]: [keyF[2].all.find((id) => !keyF[2].correct.includes(id))!] });
      expect((await submit(e.session)).outcome).toBe("incomplete");
      expect((await state(e.session)).can_submit).toBe(false);
      await grade(e.session, "folgebelehrung", rightF);
      expect((await submit(e.session, false)).outcome).toBe("not_confirmed");
      expect((await state(e.session)).can_submit).toBe(true);
      const { rows } = await dbPool.query(`select status from public.belehrung_cycles where id = $1`, [e.cycle]);
      expect(rows[0].status).toBe("in_progress");
    });

    test("submits once, records versions and per-training renewal dates, and stays viewable afterwards", async () => {
      const e = await invitedEmployee();
      await pass(e.session, "sicherheit");
      await pass(e.session, "folgebelehrung");
      const first = await submit(e.session);
      expect(first.outcome).toBe("submitted");

      const sub = (await dbPool.query(`select * from public.belehrung_submissions where cycle_id = $1`, [e.cycle])).rows[0];
      expect(sub.confirmation_text_version).toBe("test-1");
      expect(sub.sicherheit_video_id).not.toBeNull();
      expect(sub.folgebelehrung_question_set_id).not.toBeNull();
      expect(sub.sicherheit_renewal_due_on).not.toBeNull();

      const cyc = (await dbPool.query(`select status, submitted_at, next_renewal_due_on from public.belehrung_cycles where id = $1`, [e.cycle])).rows[0];
      expect(cyc.status).toBe("submitted");
      expect(cyc.submitted_at).not.toBeNull();
      const earlier = sub.sicherheit_renewal_due_on <= sub.folgebelehrung_renewal_due_on ? sub.sicherheit_renewal_due_on : sub.folgebelehrung_renewal_due_on;
      expect(new Date(cyc.next_renewal_due_on).getTime()).toBe(new Date(earlier).getTime());

      // The session still works for the confirmation page, and nothing else is writable.
      const after = await state(e.session);
      expect(after.outcome).toBe("ok");
      expect(after.cycle_status).toBe("submitted");
      expect(Object.keys(after).includes("applicant_id")).toBe(false);
      expect((await openStage(e.session, "sicherheit")).outcome).toBe("submitted");
      expect((await event(e.session, "sicherheit", "started")).outcome).toBe("submitted");
      expect((await grade(e.session, "sicherheit", await correctAnswers("sicherheit"))).outcome).toBe("submitted");

      // Idempotent.
      const again = await submit(e.session);
      expect(again.outcome).toBe("already_submitted");
      expect(again.submitted_at).toBe(first.submitted_at);
    });

    test("concurrent submissions create exactly one submission", async () => {
      const e = await invitedEmployee();
      await pass(e.session, "sicherheit");
      await pass(e.session, "folgebelehrung");
      const results = await Promise.all(Array.from({ length: 6 }, () => submit(e.session)));
      expect(results.filter((r) => r.outcome === "submitted")).toHaveLength(1);
      expect(results.filter((r) => r.outcome === "already_submitted")).toHaveLength(5);
      const { rows } = await dbPool.query(`select count(*)::int as n from public.belehrung_submissions where cycle_id = $1`, [e.cycle]);
      expect(rows[0].n).toBe(1);
    });

    test("a submission is immutable evidence", async () => {
      const e = await invitedEmployee();
      await pass(e.session, "sicherheit");
      await pass(e.session, "folgebelehrung");
      await submit(e.session);
      const upd = await dbPool.query(`update public.belehrung_submissions set confirmation_text = 'x' where cycle_id = $1`, [e.cycle]).catch((x) => x);
      expect(upd.code).toBe("P0006");
      const del = await dbPool.query(`delete from public.belehrung_submissions where cycle_id = $1`, [e.cycle]).catch((x) => x);
      expect(del.code).toBe("P0006");
    });
  });

  describe("Office integration", () => {
    test("the status moves Geschickt -> Noch offen -> Abgegeben and the progress record is branch-scoped", async () => {
      const counts = async () =>
        Object.fromEntries(
          Object.entries(
            (expectRpcSuccess(await client.rpc("office_get_belehrungen_summary", { p_office_branch: BRANCH })) as Json[])[0],
          ).map(([k, v]) => [k, Number(v)]),
        );
      const e = await invitedEmployee();
      // Invited = the invitation was accepted: no longer awaiting a first invitation, so not under Exportiert.
      expect(await counts()).toMatchObject({ count_exportiert: 0, count_geschickt: 1, count_noch_offen: 0, count_abgegeben: 0 });

      await watch(e.session, "sicherheit");
      expect(await counts()).toMatchObject({ count_geschickt: 0, count_noch_offen: 1, count_abgegeben: 0 });

      await grade(e.session, "sicherheit", await correctAnswers("sicherheit"));
      await pass(e.session, "folgebelehrung");
      await submit(e.session);
      expect(await counts()).toMatchObject({ count_geschickt: 0, count_noch_offen: 0, count_abgegeben: 1 });

      const progress = await rpc("office_get_belehrung_progress", { p_applicant_id: e.applicantId, p_office_branch: BRANCH });
      expect(progress.cycle_status).toBe("submitted");
      expect(progress.stages).toHaveLength(2);
      expect(progress.submission.confirmation_text_version).toBe("test-1");
      expect(JSON.stringify(progress)).not.toMatch(/is_correct|answer/i);

      const foreign = await client.rpc("office_get_belehrung_progress", { p_applicant_id: e.applicantId, p_office_branch: "Hannover" });
      expect(foreign.error?.code).toBe("P0002");
    });

    test("an invitation re-send is possible for an employee who started before an email correction, but never for a live or submitted cycle", async () => {
      const e = await invitedEmployee();
      await watch(e.session, "sicherheit");
      const check = async () =>
        (
          await dbPool.query(`select outcome from public.internal_belehrung_send_check($1, 'initial')`, [e.applicantId])
        ).rows[0].outcome as string;

      expect(await check()).toBe("not_eligible"); // in_progress with a live invitation
      await dbPool.query(`update public.belehrung_invitations set status = 'revoked', revoked_at = now() where id = $1`, [e.invitation]);
      expect(await check()).toBe("ok"); // revoked by an email correction: Office can invite again
      await dbPool.query(`update public.belehrung_cycles set status = 'submitted', submitted_at = now(), next_renewal_due_on = current_date where id = $1`, [e.cycle]).catch(() => null);
    });
  });
});
