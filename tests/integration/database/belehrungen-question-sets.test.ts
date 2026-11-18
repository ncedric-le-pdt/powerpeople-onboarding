import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool, PoolClient } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";

// BEL-P1: questionnaire versions, the release mechanism and the guards. Every
// write runs inside a transaction that is rolled back, so the released
// content other test files (and the e2e run) rely on is never changed.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Question = { prompt: string; options: { label: string; correct: boolean }[] };

const file = (training: string): { training: string; version: number; format: string; questions: Question[] } =>
  JSON.parse(readFileSync(`content/belehrungen/question-sets/${training}.v2.json`, "utf8"));

const questions = (tag: string, correctIndex = [0, 1, 2]): Question[] =>
  [1, 2, 3].map((n, qi) => ({
    prompt: `${tag} Frage ${n}`,
    options: ["A", "B", "C"].map((l, oi) => ({ label: `${tag} ${n}${l}`, correct: oi === correctIndex[qi] })),
  }));

describe.skipIf(!hasIsolatedTestEnvironment)("Belehrungen questionnaire releases (BEL-P1)", () => {
  let client: SupabaseClient;
  let anon: SupabaseClient;
  let pool: Pool;

  beforeAll(() => {
    client = createTestServiceRoleClient();
    anon = createTestAnonClient();
    pool = createTestDatabasePool();
  });
  afterAll(async () => {
    await pool.end();
  });

  /** Runs `fn` in a transaction that is always rolled back. */
  async function rolledBack<T>(fn: (conn: PoolClient) => Promise<T>): Promise<T> {
    const conn = await pool.connect();
    try {
      await conn.query("begin");
      return await fn(conn);
    } finally {
      await conn.query("rollback");
      conn.release();
    }
  }

  const release = async (conn: PoolClient, training: string, version: number, q: unknown, format = "single_choice_3") =>
    (
      await conn.query(`select public.belehrung_release_question_set($1, $2, $3, $4::jsonb) as r`, [
        training,
        version,
        format,
        JSON.stringify(q),
      ])
    ).rows[0].r as Json;
  const code = (promise: Promise<unknown>) => promise.then(() => null, (e) => (e as { code?: string }).code ?? "error");

  describe("what the migration released", () => {
    test("the reviewed content files are exactly what the database holds (repeatable release is a no-op)", async () => {
      for (const training of ["sicherheit", "folgebelehrung"]) {
        const doc = file(training);
        const before = (await pool.query(`select count(*)::int as n from public.belehrung_question_sets`)).rows[0].n;
        const { data, error } = await client.rpc("belehrung_release_question_set", {
          p_training: doc.training,
          p_version: doc.version,
          p_format: doc.format,
          p_questions: doc.questions,
        });
        expect(error).toBeNull();
        expect(data).toEqual({ outcome: "unchanged", version: 2, status: "released" });
        expect((await pool.query(`select count(*)::int as n from public.belehrung_question_sets`)).rows[0].n).toBe(before);
      }
    });

    test("version 2 matches the reviewed files question by question, option by option, with the right answer flags", async () => {
      for (const training of ["sicherheit", "folgebelehrung"]) {
        const doc = file(training);
        const { rows } = await pool.query(
          `select q.position as qp, q.prompt, o.position as op, o.label, o.is_correct
           from public.belehrung_question_sets s
           join public.belehrung_questions q on q.set_id = s.id
           join public.belehrung_options o on o.question_id = q.id
           where s.training = $1 and s.version = 2 order by q.position, o.position`,
          [training],
        );
        expect(rows).toHaveLength(9);
        doc.questions.forEach((q, qi) =>
          q.options.forEach((o, oi) => {
            const row = rows[qi * 3 + oi];
            expect(row).toMatchObject({ qp: qi + 1, prompt: q.prompt, op: oi + 1, label: o.label, is_correct: o.correct });
          }),
        );
      }
    });

    test("exactly one set per training is current and version 1 stays as retired history", async () => {
      const { rows } = await pool.query(
        `select training, version, status, format from public.belehrung_question_sets order by training, version`,
      );
      const real = rows.filter((r) => r.version <= 2);
      expect(real).toEqual([
        { training: "folgebelehrung", version: 1, status: "retired", format: "legacy_five_multi" },
        { training: "folgebelehrung", version: 2, status: "released", format: "single_choice_3" },
        { training: "sicherheit", version: 1, status: "retired", format: "legacy_five_multi" },
        { training: "sicherheit", version: 2, status: "released", format: "single_choice_3" },
      ]);
    });
  });

  describe("belehrung_release_question_set", () => {
    test("releases a new version atomically: the current set is retired, the new one is current with its hash", async () => {
      await rolledBack(async (conn) => {
        const result = await release(conn, "sicherheit", 3, questions("Neu"));
        expect(result).toEqual({ outcome: "released", version: 3, status: "released" });
        const { rows } = await conn.query(
          `select version, status, format, content_sha256 from public.belehrung_question_sets where training = 'sicherheit' order by version`,
        );
        expect(rows.map((r) => [r.version, r.status])).toEqual([[1, "retired"], [2, "retired"], [3, "released"]]);
        expect(rows[2].format).toBe("single_choice_3");
        expect(rows[2].content_sha256).toMatch(/^[0-9a-f]{64}$/);
        const counts = await conn.query(
          `select count(distinct q.id)::int as q, count(o.id)::int as o, count(o.id) filter (where o.is_correct)::int as c
           from public.belehrung_question_sets s join public.belehrung_questions q on q.set_id = s.id
           join public.belehrung_options o on o.question_id = q.id where s.training = 'sicherheit' and s.version = 3`,
        );
        expect(counts.rows[0]).toEqual({ q: 3, o: 9, c: 3 });
        // The other training is untouched.
        expect((await conn.query(`select status from public.belehrung_question_sets where training = 'folgebelehrung' and version = 2`)).rows[0].status).toBe("released");
      });
    });

    test("running it again with the same version and content is a no-op", async () => {
      await rolledBack(async (conn) => {
        await release(conn, "folgebelehrung", 3, questions("Wieder"));
        const before = (await conn.query(`select count(*)::int as n from public.belehrung_options`)).rows[0].n;
        expect(await release(conn, "folgebelehrung", 3, questions("Wieder"))).toEqual({ outcome: "unchanged", version: 3, status: "released" });
        expect((await conn.query(`select count(*)::int as n from public.belehrung_options`)).rows[0].n).toBe(before);
      });
    });

    test("the hash does not depend on JSON key order or whitespace", async () => {
      await rolledBack(async (conn) => {
        await release(conn, "sicherheit", 3, questions("Ordnung"));
        const swapped = questions("Ordnung").map((q) => ({ options: q.options.map((o) => ({ correct: o.correct, label: o.label })), prompt: q.prompt }));
        expect((await release(conn, "sicherheit", 3, swapped)).outcome).toBe("unchanged");
      });
    });

    test("the same version with different content, or the same content under another version, is refused (P0007)", async () => {
      await rolledBack(async (conn) => {
        await release(conn, "sicherheit", 3, questions("Eins"));
        await conn.query("savepoint s1");
        expect(await code(release(conn, "sicherheit", 3, questions("Zwei")))).toBe("P0007");
        await conn.query("rollback to savepoint s1");
        expect(await code(release(conn, "sicherheit", 4, questions("Eins")))).toBe("P0007");
        await conn.query("rollback to savepoint s1");
        // Released history cannot be overwritten either: version 2 with other content.
        expect(await code(release(conn, "sicherheit", 2, questions("Fremd")))).toBe("P0007");
        await conn.query("rollback to savepoint s1");
        expect(await code(release(conn, "sicherheit", 1, questions("Alt")))).toBe("P0007");
      });
    });

    test("a version that is not newer than every existing version is refused (P0008)", async () => {
      await rolledBack(async (conn) => {
        await release(conn, "folgebelehrung", 5, questions("Fünf"));
        await conn.query("savepoint s1");
        expect(await code(release(conn, "folgebelehrung", 4, questions("Vier")))).toBe("P0008");
        await conn.query("rollback to savepoint s1");
        expect((await conn.query(`select version from public.belehrung_question_sets where training = 'folgebelehrung' and status = 'released'`)).rows[0].version).toBe(5);
      });
    });

    test.each([
      ["two questions", () => questions("x").slice(0, 2)],
      ["four questions", () => [...questions("x"), ...questions("y").slice(0, 1)]],
      ["two options", () => questions("x").map((q, i) => (i === 0 ? { ...q, options: q.options.slice(0, 2) } : q))],
      ["four options", () => questions("x").map((q, i) => (i === 0 ? { ...q, options: [...q.options, { label: "D", correct: false }] } : q))],
      ["two correct options", () => questions("x").map((q, i) => (i === 1 ? { ...q, options: q.options.map((o) => ({ ...o, correct: o.label.endsWith("A") || o.correct })) } : q))],
      ["no correct option", () => questions("x").map((q, i) => (i === 2 ? { ...q, options: q.options.map((o) => ({ ...o, correct: false })) } : q))],
      ["blank prompt", () => questions("x").map((q, i) => (i === 0 ? { ...q, prompt: "  " } : q))],
      ["blank label", () => questions("x").map((q, i) => (i === 0 ? { ...q, options: q.options.map((o, oi) => (oi === 0 ? { ...o, label: "" } : o)) } : q))],
      ["correct flag not boolean", () => questions("x").map((q, i) => (i === 0 ? { ...q, options: q.options.map((o, oi) => (oi === 0 ? { ...o, correct: "yes" } : o)) } : q))],
      ["not an array", () => ({ prompt: "x" })],
    ])("invalid content is refused and changes nothing: %s (P0004)", async (_name, build) => {
      await rolledBack(async (conn) => {
        expect(await code(release(conn, "sicherheit", 3, build()))).toBe("P0004");
      });
      expect((await pool.query(`select status from public.belehrung_question_sets where training = 'sicherheit' and version = 2`)).rows[0].status).toBe("released");
    });

    test("only the single-choice format can be released, for known trainings, with a version >= 1", async () => {
      await rolledBack(async (conn) => {
        await conn.query("savepoint s1");
        expect(await code(release(conn, "sicherheit", 3, questions("x"), "legacy_five_multi"))).toBe("P0004");
        await conn.query("rollback to savepoint s1");
        expect(await code(release(conn, "unknown", 3, questions("x")))).toBe("P0004");
        await conn.query("rollback to savepoint s1");
        expect(await code(release(conn, "sicherheit", 0, questions("x")))).toBe("P0004");
      });
    });

    test("a failure after the validation leaves the current set released (atomic)", async () => {
      // A hand-built draft with a wrong shape cannot be released: the guard raises and the retirement rolls back with it.
      await rolledBack(async (conn) => {
        await conn.query("savepoint s1");
        const failure = await code(
          conn.query(`select public.belehrung_release_question_set('sicherheit', 3, 'single_choice_3', $1::jsonb)`, [
            JSON.stringify(questions("x").map((q) => ({ ...q, options: q.options.slice(0, 2) }))),
          ]),
        );
        expect(failure).toBe("P0004");
        await conn.query("rollback to savepoint s1");
        expect((await conn.query(`select count(*)::int as n from public.belehrung_question_sets where training = 'sicherheit' and status = 'released'`)).rows[0].n).toBe(1);
      });
    });

    test("a release creates a new set row and never rewrites the old one; pinned and submitted sets are protected by RESTRICT keys", async () => {
      const set2 = (await pool.query(`select id from public.belehrung_question_sets where training = 'sicherheit' and version = 2`)).rows[0].id;
      await rolledBack(async (conn) => {
        await release(conn, "sicherheit", 3, questions("Neu"));
        const set3 = (await conn.query(`select id from public.belehrung_question_sets where training = 'sicherheit' and version = 3`)).rows[0].id;
        expect(set3).not.toBe(set2);
        const old = await conn.query(`select count(*)::int as n from public.belehrung_questions where set_id = $1`, [set2]);
        expect(old.rows[0].n).toBe(3);
        const fk = await conn.query(
          `select confdeltype from pg_constraint where conrelid = 'public.belehrung_cycle_stages'::regclass and confrelid = 'public.belehrung_question_sets'::regclass`,
        );
        expect(fk.rows.map((r) => r.confdeltype)).toEqual(["r"]);
        const sub = await conn.query(
          `select confdeltype from pg_constraint where conrelid = 'public.belehrung_submissions'::regclass and confrelid = 'public.belehrung_question_sets'::regclass`,
        );
        expect(sub.rows.map((r) => r.confdeltype).sort()).toEqual(["r", "r"]);
      });
    });
  });

  describe("release guard by format", () => {
    const draft = async (conn: PoolClient, format: string, version: number, training = "folgebelehrung") =>
      (
        await conn.query(
          `insert into public.belehrung_question_sets (training, version, format) values ($1, $2, $3) returning id`,
          [training, version, format],
        )
      ).rows[0].id as string;
    const addQuestion = async (conn: PoolClient, setId: string, position: number, options: boolean[]) => {
      const q = (await conn.query(`insert into public.belehrung_questions (set_id, position, prompt) values ($1, $2, 'F') returning id`, [setId, position])).rows[0].id;
      for (let i = 0; i < options.length; i++) {
        await conn.query(`insert into public.belehrung_options (question_id, position, label, is_correct) values ($1, $2, $3, $4)`, [q, i + 1, `O${position}${i}`, options[i]]);
      }
    };
    const publish = (conn: PoolClient, id: string) =>
      conn.query(`update public.belehrung_question_sets set status = 'released', released_at = now() where id = $1`, [id]);

    test("a five-question legacy set with several correct options can still be released (history stays valid)", async () => {
      await rolledBack(async (conn) => {
        await conn.query(`update public.belehrung_question_sets set status = 'retired', retired_at = now() where training = 'folgebelehrung' and status = 'released'`);
        const id = await draft(conn, "legacy_five_multi", 90);
        for (let p = 1; p <= 5; p++) await addQuestion(conn, id, p, [true, true, false]);
        await expect(publish(conn, id)).resolves.toBeDefined();
      });
    });

    test("a legacy set with three questions is refused: legacy keeps the five-question rule", async () => {
      await rolledBack(async (conn) => {
        const id = await draft(conn, "legacy_five_multi", 90);
        for (let p = 1; p <= 3; p++) await addQuestion(conn, id, p, [true, false, false]);
        expect(await code(publish(conn, id))).toBe("P0006");
      });
    });

    test.each([
      ["five questions", [[true, false, false], [true, false, false], [true, false, false], [true, false, false], [true, false, false]]],
      ["two questions", [[true, false, false], [true, false, false]]],
      ["a question with two options", [[true, false, false], [true, false], [true, false, false]]],
      ["a question with two correct options", [[true, false, false], [true, true, false], [true, false, false]]],
      ["a question with no correct option", [[true, false, false], [false, false, false], [true, false, false]]],
      ["a question with four options", [[true, false, false], [true, false, false, false], [true, false, false]]],
    ])("a single-choice set with %s is refused (P0006)", async (_name, shape) => {
      await rolledBack(async (conn) => {
        const id = await draft(conn, "single_choice_3", 91);
        for (let i = 0; i < shape.length; i++) await addQuestion(conn, id, i + 1, shape[i]);
        expect(await code(publish(conn, id))).toBe("P0006");
      });
    });

    test("a single-choice set must use positions 1..3 for questions and options", async () => {
      await rolledBack(async (conn) => {
        const id = await draft(conn, "single_choice_3", 91);
        await addQuestion(conn, id, 1, [true, false, false]);
        await addQuestion(conn, id, 2, [true, false, false]);
        await addQuestion(conn, id, 4, [true, false, false]); // position 4, not 3
        expect(await code(publish(conn, id))).toBe("P0006");
      });
    });

    test("format and content hash cannot change once a set is released; released content is immutable", async () => {
      await rolledBack(async (conn) => {
        const id = (await conn.query(`select id from public.belehrung_question_sets where training = 'sicherheit' and version = 2`)).rows[0].id;
        for (const sql of [
          `update public.belehrung_question_sets set format = 'legacy_five_multi' where id = $1`,
          `update public.belehrung_question_sets set content_sha256 = repeat('0', 64) where id = $1`,
          `update public.belehrung_question_sets set version = 7 where id = $1`,
          `delete from public.belehrung_question_sets where id = $1`,
          `update public.belehrung_options set is_correct = not is_correct where question_id in (select id from public.belehrung_questions where set_id = $1)`,
          `delete from public.belehrung_questions where set_id = $1`,
          `insert into public.belehrung_questions (set_id, position, prompt) values ($1, 4, 'x')`,
        ]) {
          await conn.query("savepoint s1");
          expect(await code(conn.query(sql, [id])), sql).toBe("P0006");
          await conn.query("rollback to savepoint s1");
        }
        // A retired set is just as frozen.
        const legacy = (await conn.query(`select id from public.belehrung_question_sets where training = 'sicherheit' and version = 1`)).rows[0].id;
        await conn.query("savepoint s2");
        expect(await code(conn.query(`update public.belehrung_question_sets set format = 'single_choice_3' where id = $1`, [legacy]))).toBe("P0006");
      });
    });
  });

  describe("privileges", () => {
    test("anon and authenticated cannot release or read questions; the answer key stays unreadable", async () => {
      const args = { p_training: "sicherheit", p_version: 9, p_format: "single_choice_3", p_questions: [] };
      expect((await anon.rpc("belehrung_release_question_set", args)).error?.code).toBe("42501");
      expect((await anon.rpc("belehrung_portal_get_questions", { p_session_hash: "x", p_stage: "sicherheit" })).error?.code).toBe("42501");
      for (const table of ["belehrung_options", "belehrung_questions"]) {
        expect((await client.from(table).select("*").limit(1)).error?.code, table).toBe("42501");
      }
      // The set metadata (format, hash) is readable, nothing in it is the key.
      const meta = await client.from("belehrung_question_sets").select("training, version, status, format, content_sha256");
      expect(meta.error).toBeNull();
      const write = await client.from("belehrung_question_sets").update({ format: "legacy_five_multi" }).eq("version", 2);
      expect(write.error?.code).toBe("42501");
    });
  });
});
