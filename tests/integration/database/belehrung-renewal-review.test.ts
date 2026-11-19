import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool, PoolClient } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";

// The auditable record of the renewal-interval review. Everything that changes data runs in a transaction that is
// rolled back: belehrung_settings is one shared row and the audit events are immutable, so a committed review would
// leak into every other test file (and could never be removed again).

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const SENTENCE = (months: number) => `Ich bestätige das Erneuerungsintervall von ${months} Monaten für Sicherheitsbelehrung und Folgebelehrung`;

describe.skipIf(!hasIsolatedTestEnvironment)("renewal interval review record", () => {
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
  const record = (conn: PoolClient, actor: string, months: number, statement: string) =>
    conn.query(`select public.belehrung_record_renewal_review($1, $2, $3) as r`, [actor, months, statement]).then((r) => r.rows[0].r);
  const code = (p: Promise<unknown>) => p.then(() => null, (e) => (e as { code?: string }).code ?? "error");
  const settings = async (conn: PoolClient) => (await conn.query(`select * from public.belehrung_settings`)).rows[0];

  test("the starting point is untouched: 12 months, not reviewed, nothing recorded, no automation", async () => {
    const s = (await pool.query(`select * from public.belehrung_settings`)).rows[0];
    expect(s.renewal_interval_months).toBe(12);
    expect(s.renewal_interval_reviewed_at).toBeNull();
    expect((await pool.query(`select count(*)::int as n from public.belehrung_settings_events where actor <> 'integration-test'`)).rows[0].n).toBe(0);
  });

  test("recording stores the database time, who confirmed and the exact sentence", async () => {
    await rolledBack(async (conn) => {
      const before = Date.now();
      const out = await record(conn, "  Owner  ", 12, SENTENCE(12));
      expect(out).toMatchObject({ outcome: "recorded", renewal_interval_months: 12 });

      const s = await settings(conn);
      expect(s.renewal_interval_reviewed_at).not.toBeNull();
      // The time is "now" of the database (a transaction timestamp), never something the caller chose.
      expect(Math.abs(new Date(s.renewal_interval_reviewed_at).getTime() - before)).toBeLessThan(60_000);
      expect(new Date(out.reviewed_at).getTime()).toBe(new Date(s.renewal_interval_reviewed_at).getTime());

      const events = (await conn.query(`select * from public.belehrung_settings_events where actor <> 'integration-test'`)).rows;
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        event_type: "renewal_interval_reviewed", renewal_interval_months: 12, actor: "Owner", statement: SENTENCE(12),
      });
      expect(new Date(events[0].created_at).getTime()).toBe(new Date(s.renewal_interval_reviewed_at).getTime());
    });
  });

  test("the function has no timestamp parameter: a review cannot be backdated through it", async () => {
    const { rows } = await pool.query(
      `select pg_get_function_identity_arguments(p.oid) as args from pg_proc p
       where p.proname = 'belehrung_record_renewal_review' and p.pronamespace = 'public'::regnamespace`,
    );
    expect(rows).toEqual([{ args: "p_actor text, p_interval_months integer, p_statement text" }]);
  });

  test("a second call reports the first review and changes nothing", async () => {
    await rolledBack(async (conn) => {
      const first = await record(conn, "Owner", 12, SENTENCE(12));
      const second = await record(conn, "Someone else", 12, SENTENCE(12));
      expect(second).toMatchObject({ outcome: "already_reviewed" });
      expect(new Date(second.reviewed_at).getTime()).toBe(new Date(first.reviewed_at).getTime());
      expect((await conn.query(`select count(*)::int as n from public.belehrung_settings_events where actor <> 'integration-test'`)).rows[0].n).toBe(1);
      expect((await conn.query(`select actor from public.belehrung_settings_events where actor <> 'integration-test'`)).rows[0].actor).toBe("Owner");
    });
  });

  test("the wrong sentence, another interval, an empty or over-long name and an empty statement are refused", async () => {
    await rolledBack(async (conn) => {
      for (const [actor, months, statement, expected] of [
        ["Owner", 12, SENTENCE(24), "P0011"],
        ["Owner", 12, SENTENCE(12) + " ", "P0011"],
        ["Owner", 12, "ok", "P0011"],
        ["Owner", 12, "", "P0011"],
        ["Owner", 24, SENTENCE(24), "P0007"],
        ["Owner", 6, SENTENCE(6), "P0007"],
        ["", 12, SENTENCE(12), "P0004"],
        ["x".repeat(81), 12, SENTENCE(12), "P0004"],
      ] as const) {
        await conn.query("savepoint s");
        expect(await code(record(conn, actor, months, statement)), `${actor}|${months}|${statement}`).toBe(expected);
        await conn.query("rollback to savepoint s");
      }
      expect((await settings(conn)).renewal_interval_reviewed_at).toBeNull();
      expect((await conn.query(`select count(*)::int as n from public.belehrung_settings_events where actor <> 'integration-test'`)).rows[0].n).toBe(0);
    });
  });

  test("a direct UPDATE cannot backdate or silently set the review, even for the database owner", async () => {
    await rolledBack(async (conn) => {
      for (const sql of [
        `update public.belehrung_settings set renewal_interval_reviewed_at = '2026-01-01T00:00:00Z'`,
        `update public.belehrung_settings set renewal_interval_reviewed_at = now()`, // "now" but no audit event
        `update public.belehrung_settings set renewal_interval_reviewed_at = now() - interval '1 second'`,
      ]) {
        await conn.query("savepoint s");
        expect(await code(conn.query(sql)), sql).toBe("P0006");
        await conn.query("rollback to savepoint s");
      }
      // An audit event for another interval does not authorize it either.
      await conn.query("savepoint s2");
      await conn.query(`insert into public.belehrung_settings_events (event_type, renewal_interval_months, actor, statement) values ('renewal_interval_reviewed', 24, 'a', 's')`);
      expect(await code(conn.query(`update public.belehrung_settings set renewal_interval_reviewed_at = now()`))).toBe("P0006");
      await conn.query("rollback to savepoint s2");
      expect((await settings(conn)).renewal_interval_reviewed_at).toBeNull();
    });
  });

  test("an existing review can neither be moved nor re-set, and unrelated updates still work", async () => {
    await rolledBack(async (conn) => {
      await record(conn, "Owner", 12, SENTENCE(12));
      await conn.query("savepoint s");
      expect(await code(conn.query(`update public.belehrung_settings set renewal_interval_reviewed_at = now() + interval '1 day'`))).toBe("P0006");
      await conn.query("rollback to savepoint s");
      // Settings that have nothing to do with the review are not blocked by the guard.
      await conn.query(`update public.belehrung_settings set updated_at = now()`);
    });
  });

  test("changing the interval clears the review: a review always refers to the interval it was given for", async () => {
    await rolledBack(async (conn) => {
      await record(conn, "Owner", 12, SENTENCE(12));
      expect((await settings(conn)).renewal_interval_reviewed_at).not.toBeNull();
      await conn.query(`update public.belehrung_settings set renewal_interval_months = 24`);
      const s = await settings(conn);
      expect(s.renewal_interval_months).toBe(24);
      expect(s.renewal_interval_reviewed_at).toBeNull();
      // And the old sentence no longer fits the new interval.
      expect(await code(record(conn, "Owner", 24, SENTENCE(12)))).toBe("P0011");
    });
  });

  test("the audit trail is immutable", async () => {
    await rolledBack(async (conn) => {
      await record(conn, "Owner", 12, SENTENCE(12));
      for (const sql of [
        `update public.belehrung_settings_events set actor = 'x'`,
        `delete from public.belehrung_settings_events`,
        `truncate public.belehrung_settings_events`,
      ]) {
        await conn.query("savepoint s");
        expect(await code(conn.query(sql)), sql).toBe("P0006");
        await conn.query("rollback to savepoint s");
      }
    });
  });

  test("only the server can call it or read the trail; settings stay unwritable for the API roles", async () => {
    const args = { p_actor: "a", p_interval_months: 12, p_statement: "s" };
    expect((await anon.rpc("belehrung_record_renewal_review", args)).error?.code).toBe("42501");
    expect((await anon.from("belehrung_settings_events").select("*")).error?.code).toBe("42501");
    expect((await client.from("belehrung_settings_events").select("id").limit(1)).error).toBeNull();
    const write = await client.from("belehrung_settings").update({ renewal_interval_reviewed_at: new Date().toISOString() }).eq("singleton", true);
    expect(write.error?.code).toBe("42501");
    const forge = await client.from("belehrung_settings_events").insert({ event_type: "renewal_interval_reviewed", renewal_interval_months: 12, actor: "a", statement: "s" });
    expect(forge.error?.code).toBe("42501");
  });
});
