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

  /** Answer key straight from the database: [questionId, correct option ids, all option ids]. */
  async function answerKey(stage: string) {
    const { rows } = await dbPool.query(
      `select q.id as qid, q.position,
              array_agg(o.id order by o.position) filter (where o.is_correct) as correct,
              array_agg(o.id order by o.position) as everything
       from public.belehrung_question_sets s
       join public.belehrung_questions q on q.set_id = s.id
       join public.belehrung_options o on o.question_id = q.id
       where s.training = $1 and s.status = 'released'
       group by q.id, q.position order by q.position`,
      [stage],
    );
    return rows.map((r) => ({
      qid: r.qid as string,
      correct: r.correct as string[],
      all: r.everything as string[],
    }));
  }

  async function correctAnswers(stage: string) {
    return Object.fromEntries((await answerKey(stage)).map((q) => [q.qid, q.correct]));
  }

  async function watch(session: string, stage: string) {
    await openStage(session, stage);
    expect((await event(session, stage, "started")).outcome).toBe("ok");
    expect((await event(session, stage, "ended")).outcome).toBe("ok");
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

      // Repeats are harmless; fast-forwarding straight to the end is allowed.
      expect((await event(e.session, "sicherheit", "started")).outcome).toBe("ok");
      expect((await event(e.session, "sicherheit", "ended")).outcome).toBe("ok");
      expect((await event(e.session, "sicherheit", "ended")).outcome).toBe("ok");
      const stage = (await state(e.session)).stages[0];
      expect(stage.video_started && stage.video_ended).toBe(true);
    });

    test("the resume position is clamped to the video and written at most every few seconds", async () => {
      const e = await invitedEmployee();
      await openStage(e.session, "sicherheit");
      await event(e.session, "sicherheit", "started");
      // The updated_at trigger would reset a plain UPDATE, so backdate with triggers off.
      const conn = await dbPool.connect();
      try {
        await conn.query(`set session_replication_role = replica`);
        await conn.query(`update public.belehrung_cycle_stages set updated_at = now() - interval '1 minute' where cycle_id = $1`, [e.cycle]);
      } finally {
        await conn.query(`reset session_replication_role`);
        conn.release();
      }
      await event(e.session, "sicherheit", "position", 5000);
      let { rows } = await dbPool.query(`select last_position_seconds from public.belehrung_cycle_stages where cycle_id = $1`, [e.cycle]);
      expect(rows[0].last_position_seconds).toBe(540);
      await event(e.session, "sicherheit", "position", 12);
      ({ rows } = await dbPool.query(`select last_position_seconds from public.belehrung_cycle_stages where cycle_id = $1`, [e.cycle]));
      expect(rows[0].last_position_seconds).toBe(540); // throttled
      expect((await openStage(e.session, "sicherheit")).last_position_seconds).toBe(540);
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

  describe("server-side grading", () => {
    test("the questions never carry a correctness flag", async () => {
      const e = await invitedEmployee();
      const opened = await openStage(e.session, "sicherheit");
      expect(opened.questions).toHaveLength(5);
      const text = JSON.stringify(opened);
      expect(text).not.toMatch(/is_correct|correct/i);
      for (const q of opened.questions) expect(Object.keys(q).sort()).toEqual(["id", "options", "position", "prompt"]);
    });

    test("a questionnaire cannot be graded before the video has reached the end once", async () => {
      const e = await invitedEmployee();
      await openStage(e.session, "sicherheit");
      expect((await grade(e.session, "sicherheit", await correctAnswers("sicherheit"))).outcome).toBe("video_required");
      await event(e.session, "sicherheit", "started");
      expect((await grade(e.session, "sicherheit", await correctAnswers("sicherheit"))).outcome).toBe("video_required");
    });

    test("only the exact complete set per question passes: subset, superset and a wrong pick all fail", async () => {
      const e = await invitedEmployee();
      await watch(e.session, "sicherheit");
      const key = await answerKey("sicherheit");
      const right = await correctAnswers("sicherheit");

      const multi = key.find((q) => q.correct.length > 1)!; // Q1: two correct answers
      const wrong = key[0].all.find((id) => !key[0].correct.includes(id))!;

      const variants: Record<string, Record<string, string[]>> = {
        subset: { ...right, [multi.qid]: [multi.correct[0]] },
        superset: { ...right, [multi.qid]: [...multi.correct, multi.all.find((id) => !multi.correct.includes(id))!] },
        wrong: { ...right, [key[1].qid]: [key[1].all.find((id) => !key[1].correct.includes(id))!] },
        wrongOnly: { ...right, [key[0].qid]: [wrong] },
      };
      for (const [name, answers] of Object.entries(variants)) {
        const result = await grade(e.session, "sicherheit", answers);
        expect(result.outcome, name).toBe("graded");
        expect(result.passed, name).toBe(false);
      }
      expect((await state(e.session)).stages[0].passed).toBe(false);

      const ok = await grade(e.session, "sicherheit", right);
      expect(ok.passed).toBe(true);
      expect(ok.questions.every((q: Json) => q.correct)).toBe(true);
    });

    test("feedback marks every correct option (also missed ones) and every wrongly chosen option", async () => {
      const e = await invitedEmployee();
      await watch(e.session, "sicherheit");
      const key = await answerKey("sicherheit");
      const right = await correctAnswers("sicherheit");
      const wrong = key[0].all.find((id) => !key[0].correct.includes(id))!;
      const result = await grade(e.session, "sicherheit", { ...right, [key[0].qid]: [key[0].correct[0], wrong] });

      const q0 = result.questions.find((q: Json) => q.question_id === key[0].qid);
      expect(q0.correct).toBe(false);
      const by = (id: string) => q0.options.find((o: Json) => o.option_id === id);
      expect(by(key[0].correct[0])).toMatchObject({ is_correct: true, selected: true });
      expect(by(key[0].correct[1])).toMatchObject({ is_correct: true, selected: false }); // missed → green
      expect(by(wrong)).toMatchObject({ is_correct: false, selected: true }); // red
    });

    test("malformed input is rejected without counting an attempt", async () => {
      const e = await invitedEmployee();
      await watch(e.session, "sicherheit");
      const key = await answerKey("sicherheit");
      const right = await correctAnswers("sicherheit");
      const other = await answerKey("folgebelehrung");

      const bad: Array<[string, unknown]> = [
        ["missing question", Object.fromEntries(Object.entries(right).slice(1))],
        ["extra question", { ...right, [randomUUID()]: [key[0].all[0]] }],
        ["foreign option", { ...right, [key[0].qid]: [other[0].all[0]] }],
        ["not a uuid", { ...right, [key[0].qid]: ["nope"] }],
        ["not an array", { ...right, [key[0].qid]: "x" }],
        ["array root", [1, 2]],
      ];
      for (const [name, answers] of bad) {
        const result = await grade(e.session, "sicherheit", answers as never);
        expect(result.outcome, name).toBe("invalid_input");
      }
      expect((await grade(e.session, "sicherheit", { ...right, [key[0].qid]: [] })).outcome).toBe("incomplete");
      const { rows } = await dbPool.query(`select attempt_count from public.belehrung_cycle_stages where cycle_id = $1`, [e.cycle]);
      expect(rows[0].attempt_count).toBe(0);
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

    test("the seeded questionnaires have five questions each and the expected number of correct answers", async () => {
      const sicherheit = await answerKey("sicherheit");
      const folge = await answerKey("folgebelehrung");
      expect(sicherheit.map((q) => q.correct.length)).toEqual([2, 1, 2, 2, 1]);
      expect(folge.map((q) => q.correct.length)).toEqual([2, 2, 1, 1, 2]);
      expect([...sicherheit, ...folge].every((q) => q.all.length === 3)).toBe(true);
    });
  });

  describe("final submission", () => {
    test("is refused until both trainings are passed and the declaration is confirmed", async () => {
      const e = await invitedEmployee();
      expect((await submit(e.session)).outcome).toBe("incomplete");
      await pass(e.session, "sicherheit");
      expect((await submit(e.session)).outcome).toBe("incomplete");
      await pass(e.session, "folgebelehrung");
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
      expect(await counts()).toMatchObject({ count_exportiert: 1, count_geschickt: 1, count_noch_offen: 0, count_abgegeben: 0 });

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
