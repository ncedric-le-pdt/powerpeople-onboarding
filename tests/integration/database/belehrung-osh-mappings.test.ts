import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { expectRpcError } from "../../helpers/rpc";

// The OSH mapping and its approval audit (BEL-P4 table, BEL-P5b approval). The audit events are immutable, so
// the tests cannot delete them: each test uses fresh proposals and only the mapping rows are cleaned up.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

const statement = (training: string, type: string, key: string, name: string) =>
  `Ich genehmige die Zuordnung ${training} -> ${type} ${key} (${name})`;

describe.skipIf(!hasIsolatedTestEnvironment)("belehrung_osh_mappings approval (BEL-P5b)", () => {
  let client: SupabaseClient;
  let anon: SupabaseClient;
  let dbPool: Pool;

  beforeAll(() => {
    client = createTestServiceRoleClient();
    anon = createTestAnonClient();
    dbPool = createTestDatabasePool();
  });
  beforeEach(async () => {
    await dbPool.query(`delete from public.belehrung_osh_mappings`);
  });
  afterAll(async () => {
    await dbPool.query(`delete from public.belehrung_osh_mappings`);
    await dbPool.end();
  });

  const propose = async (over: Partial<Record<string, string>> = {}) => {
    const args = {
      p_training: "sicherheit", p_osh_type: "safety", p_osh_key: `K${randomUUID().slice(0, 6)}`, p_catalog_name: "Katalogname",
      p_catalog_entry_sha256: HASH_A, p_actor: "Proposer", ...over,
    };
    const { data, error } = await client.rpc("belehrung_osh_mapping_propose", args);
    expect(error).toBeNull();
    return { id: data as string, args };
  };
  const approveArgs = (p: Awaited<ReturnType<typeof propose>>, over: Record<string, unknown> = {}) => ({
    p_proposal_id: p.id, p_approver: "Approver",
    p_statement: statement(p.args.p_training, p.args.p_osh_type, p.args.p_osh_key, p.args.p_catalog_name),
    p_catalog_name: p.args.p_catalog_name, p_catalog_entry_sha256: p.args.p_catalog_entry_sha256, ...over,
  });
  const mappings = async () => (await dbPool.query(`select * from public.belehrung_osh_mappings order by training`)).rows;

  test("nothing is seeded: the table is empty by default and cannot be written directly", async () => {
    expect((await mappings()).length).toBe(0);
    const direct = await client
      .from("belehrung_osh_mappings")
      .insert({ training: "sicherheit", osh_type: "safety", osh_key: "4", catalog_name: "n", validated_by: "t" });
    expect(direct.error?.code).toBe("42501");
  });

  test("the single-step, free-text function of BEL-P4 no longer exists", async () => {
    const r = await client.rpc("internal_belehrung_osh_mapping_validate", {
      p_training: "sicherheit", p_osh_type: "safety", p_osh_key: "4", p_catalog_name: "n", p_validated_by: "t",
    });
    expect(r.error).not.toBeNull();
    expect((await mappings()).length).toBe(0);
  });

  test("a mapping row cannot exist without an approval event, even for the database owner", async () => {
    const insert = await dbPool
      .query(`insert into public.belehrung_osh_mappings (training, osh_type, osh_key, catalog_name, validated_by) values ('sicherheit','safety','4','n','t')`)
      .catch((e) => e);
    expect(insert.code).toBe("23514"); // belehrung_osh_mappings_approved
  });

  test("propose records an event but activates nothing", async () => {
    const p = await propose();
    expect((await mappings()).length).toBe(0);
    const { rows } = await dbPool.query(`select * from public.belehrung_osh_mapping_events where id = $1`, [p.id]);
    expect(rows[0]).toMatchObject({
      event_type: "proposed", training: "sicherheit", osh_type: "safety", osh_key: p.args.p_osh_key,
      catalog_name: "Katalogname", catalog_entry_sha256: HASH_A, actor: "Proposer", proposal_id: null, statement: null,
    });
  });

  test("approve activates the mapping, links it to its approval event and records who and what was stated", async () => {
    const p = await propose({ p_training: "folgebelehrung", p_osh_type: "health" });
    const { data, error } = await client.rpc("belehrung_osh_mapping_approve", approveArgs(p));
    expect(error).toBeNull();
    expect(data).toMatchObject({ outcome: "approved" });

    const [m] = await mappings();
    expect(m).toMatchObject({ training: "folgebelehrung", osh_type: "health", osh_key: p.args.p_osh_key, catalog_name: "Katalogname", validated_by: "Approver" });
    const event = (await dbPool.query(`select * from public.belehrung_osh_mapping_events where id = $1`, [m.approval_event_id])).rows[0];
    expect(event).toMatchObject({
      event_type: "approved", proposal_id: p.id, actor: "Approver", catalog_entry_sha256: HASH_A,
      statement: statement("folgebelehrung", "health", p.args.p_osh_key, "Katalogname"),
    });
  });

  test("approval needs the exact sentence: a different, truncated or empty statement is refused and nothing changes", async () => {
    const p = await propose();
    for (const wrong of [
      "ok", "", " " + statement("sicherheit", "safety", p.args.p_osh_key, "Katalogname"),
      statement("sicherheit", "safety", "OTHER", "Katalogname"),
      statement("folgebelehrung", "safety", p.args.p_osh_key, "Katalogname"),
      statement("sicherheit", "health", p.args.p_osh_key, "Katalogname"),
    ]) {
      expectRpcError(await client.rpc("belehrung_osh_mapping_approve", approveArgs(p, { p_statement: wrong })), "P0011");
    }
    expect((await mappings()).length).toBe(0);
    expect((await dbPool.query(`select count(*)::int as n from public.belehrung_osh_mapping_events where proposal_id = $1`, [p.id])).rows[0].n).toBe(0);
  });

  test("a catalog entry that changed since the proposal (name or hash) cannot be approved", async () => {
    const p = await propose();
    expectRpcError(await client.rpc("belehrung_osh_mapping_approve", approveArgs(p, { p_catalog_name: "Anderer Name" })), "P0007");
    expectRpcError(await client.rpc("belehrung_osh_mapping_approve", approveArgs(p, { p_catalog_entry_sha256: HASH_B })), "P0007");
    expect((await mappings()).length).toBe(0);
  });

  test("an unknown id, an approval event id and malformed input are refused", async () => {
    const p = await propose();
    expectRpcError(await client.rpc("belehrung_osh_mapping_approve", approveArgs(p, { p_proposal_id: randomUUID() })), "P0002");
    const ok = (await client.rpc("belehrung_osh_mapping_approve", approveArgs(p))).data as { event_id: string };
    // An approval event is not a proposal.
    expectRpcError(await client.rpc("belehrung_osh_mapping_approve", approveArgs(p, { p_proposal_id: ok.event_id })), "P0002");
    expectRpcError(await client.rpc("belehrung_osh_mapping_approve", approveArgs(p, { p_approver: "  " })), "P0004");
    expectRpcError(await client.rpc("belehrung_osh_mapping_approve", approveArgs(p, { p_catalog_entry_sha256: "xyz" })), "P0004");
  });

  test("approving the same proposal twice creates one approval", async () => {
    const p = await propose();
    const first = (await client.rpc("belehrung_osh_mapping_approve", approveArgs(p))).data as { outcome: string; event_id: string };
    const second = (await client.rpc("belehrung_osh_mapping_approve", approveArgs(p))).data as { outcome: string; event_id: string };
    expect(first.outcome).toBe("approved");
    expect(second).toEqual({ outcome: "already_approved", event_id: first.event_id });
    expect((await dbPool.query(`select count(*)::int as n from public.belehrung_osh_mapping_events where proposal_id = $1 and event_type = 'approved'`, [p.id])).rows[0].n).toBe(1);
    const dup = await dbPool
      .query(
        `insert into public.belehrung_osh_mapping_events (event_type, training, osh_type, osh_key, catalog_name, catalog_entry_sha256, actor, proposal_id, statement)
         values ('approved','sicherheit','safety','x','n',$1,'a',$2,'s')`,
        [HASH_A, p.id],
      )
      .catch((e) => e);
    expect(dup.code).toBe("23505");
  });

  test("only the newest proposal of a training can be approved: an older one is superseded", async () => {
    const older = await propose();
    const newer = await propose();
    expectRpcError(await client.rpc("belehrung_osh_mapping_approve", approveArgs(older)), "P0008");
    expect((await client.rpc("belehrung_osh_mapping_approve", approveArgs(newer))).error).toBeNull();
  });

  test("a mapping in use is never replaced silently: another entry for the training is refused until the first is revoked", async () => {
    const first = await propose();
    await client.rpc("belehrung_osh_mapping_approve", approveArgs(first));
    const second = await propose();
    expectRpcError(await client.rpc("belehrung_osh_mapping_approve", approveArgs(second)), "P0009");
    expect((await mappings())[0].osh_key).toBe(first.args.p_osh_key);

    expect((await client.rpc("belehrung_osh_mapping_revoke", { p_training: "sicherheit", p_actor: "Owner", p_reason: "wrong entry" })).data).toBe(true);
    expect((await mappings()).length).toBe(0);
    expect((await client.rpc("belehrung_osh_mapping_approve", approveArgs(second))).error).toBeNull();
    expect((await mappings())[0].osh_key).toBe(second.args.p_osh_key);
  });

  test("the two trainings are mapped independently", async () => {
    const a = await propose({ p_training: "sicherheit" });
    const b = await propose({ p_training: "folgebelehrung", p_osh_type: "health" });
    await client.rpc("belehrung_osh_mapping_approve", approveArgs(a));
    await client.rpc("belehrung_osh_mapping_approve", approveArgs(b));
    expect((await mappings()).map((m) => m.training)).toEqual(["folgebelehrung", "sicherheit"]);
    await client.rpc("belehrung_osh_mapping_revoke", { p_training: "sicherheit", p_actor: "Owner", p_reason: "r" });
    expect((await mappings()).map((m) => m.training)).toEqual(["folgebelehrung"]);
  });

  test("revoke stops the mapping at once, keeps the history and answers false when there is nothing to revoke", async () => {
    const p = await propose();
    const approved = (await client.rpc("belehrung_osh_mapping_approve", approveArgs(p))).data as { event_id: string };
    expect((await client.rpc("belehrung_osh_mapping_revoke", { p_training: "sicherheit", p_actor: "Owner", p_reason: "wrong key" })).data).toBe(true);
    expect((await client.rpc("belehrung_osh_mapping_revoke", { p_training: "sicherheit", p_actor: "Owner", p_reason: "again" })).data).toBe(false);
    const event = (await dbPool.query(`select * from public.belehrung_osh_mapping_events where event_type = 'revoked' and proposal_id = $1`, [approved.event_id])).rows[0];
    expect(event).toMatchObject({ actor: "Owner", reason: "wrong key", osh_key: p.args.p_osh_key, catalog_entry_sha256: HASH_A });
    expectRpcError(await client.rpc("belehrung_osh_mapping_revoke", { p_training: "sicherheit", p_actor: "Owner", p_reason: " " }), "P0004");
    expectRpcError(await client.rpc("belehrung_osh_mapping_revoke", { p_training: "x", p_actor: "Owner", p_reason: "r" }), "P0004");
  });

  test("the audit trail is immutable: no update, delete or truncate, not even by the database owner", async () => {
    const p = await propose();
    for (const sql of [
      `update public.belehrung_osh_mapping_events set actor = 'x' where id = '${p.id}'`,
      `delete from public.belehrung_osh_mapping_events where id = '${p.id}'`,
      `truncate public.belehrung_osh_mapping_events`,
    ]) {
      const result = await dbPool.query(sql).catch((e) => e);
      // TRUNCATE is stopped by the trigger or, because the table references itself, by Postgres' own FK rule.
      expect(sql.startsWith("truncate") ? ["P0006", "0A000"] : ["P0006"], sql).toContain(result.code);
    }
    expect((await dbPool.query(`select count(*)::int as n from public.belehrung_osh_mapping_events where id = $1`, [p.id])).rows[0].n).toBe(1);
  });

  test("rejects an over-long or padded key, an unknown training and type, a bad hash and an empty actor", async () => {
    const base = { p_training: "sicherheit", p_osh_type: "safety", p_osh_key: "4", p_catalog_name: "n", p_catalog_entry_sha256: HASH_A, p_actor: "a" };
    for (const bad of [
      { p_osh_key: "12345678901" }, { p_osh_key: " 4" }, { p_osh_key: "" }, { p_training: "x" }, { p_osh_type: "x" },
      { p_catalog_entry_sha256: "short" }, { p_actor: " " }, { p_catalog_name: "" },
    ]) {
      expectRpcError(await client.rpc("belehrung_osh_mapping_propose", { ...base, ...bad }), "P0004");
    }
  });

  test("anon cannot read or call anything; the audit table is readable only by the server", async () => {
    expect((await anon.from("belehrung_osh_mappings").select("*")).error?.code).toBe("42501");
    expect((await anon.from("belehrung_osh_mapping_events").select("*")).error?.code).toBe("42501");
    for (const [fn, args] of [
      ["belehrung_osh_mapping_propose", { p_training: "sicherheit", p_osh_type: "safety", p_osh_key: "4", p_catalog_name: "n", p_catalog_entry_sha256: HASH_A, p_actor: "a" }],
      ["belehrung_osh_mapping_approve", { p_proposal_id: randomUUID(), p_approver: "a", p_statement: "s", p_catalog_name: "n", p_catalog_entry_sha256: HASH_A }],
      ["belehrung_osh_mapping_revoke", { p_training: "sicherheit", p_actor: "a", p_reason: "r" }],
    ] as const) {
      expect((await anon.rpc(fn, args)).error?.code, fn).toBe("42501");
    }
    const write = await client.from("belehrung_osh_mapping_events").insert({ event_type: "proposed" });
    expect(write.error?.code).toBe("42501");
    expect((await client.from("belehrung_osh_mapping_events").select("id").limit(1)).error).toBeNull();
  });
});
