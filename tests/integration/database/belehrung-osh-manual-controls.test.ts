import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSubmittedApplicant, markExportedForLohn } from "../../helpers/receipt-fixtures";

// Package 3 / PR C: block reason persistence, manual audit immutability and the branch-scoped Office reads.
const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const OFFICE = 910404;
const ACTOR = "11111111-2222-4333-8444-555555555555";

describe.skipIf(!hasIsolatedTestEnvironment)("belehrung OSH manual controls (PR C)", () => {
  let client: SupabaseClient;
  let anon: SupabaseClient;
  let pool: Pool;
  const tracker = new TestApplicantTracker();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    anon = createTestAnonClient();
    pool = createTestDatabasePool();
    await pool.query(`insert into public.zvoove_office_branches (zvoove_office_id, branch) values ($1, 'Mannheim') on conflict do nothing`, [OFFICE]);
  });

  async function withReplica(fn: (q: (sql: string, params?: unknown[]) => Promise<unknown>) => Promise<void>) {
    const conn = await pool.connect();
    try {
      await conn.query(`set session_replication_role = replica`);
      await fn((sql, params) => conn.query(sql, params));
    } finally {
      await conn.query(`reset session_replication_role`);
      conn.release();
    }
  }

  afterEach(async () => {
    const ids = tracker.getTrackedApplicantIds();
    if (ids.length > 0) {
      await withReplica(async (q) => {
        await q(`delete from public.belehrung_osh_manual_events where applicant_id = any($1::uuid[])`, [ids]);
        await q(`delete from public.belehrung_osh_exports where applicant_id = any($1::uuid[])`, [ids]);
      });
    }
    await tracker.cleanup(client, pool);
  });

  afterAll(async () => {
    await pool.query(`delete from public.zvoove_office_branches where zvoove_office_id = $1`, [OFFICE]);
    await pool.end();
  });

  /** An exported Mannheim applicant (confirmed export, linked) with one pending ledger row. */
  async function employeeWithRow(status = "pending"): Promise<{ applicantId: string; exportId: string }> {
    const a = await createSubmittedApplicant(client, tracker);
    const id = a.applicantId;
    await pool.query(
      `insert into public.zvoove_links (applicant_id, personalnummer, personalnummer_source, resource_type, zvoove_resource_id, zvoove_office_id, branch)
       values ($1, $2, 'candidate_id', 'candidate', '300000004', $3, 'Mannheim')`,
      [id, `pc-${randomUUID()}`, OFFICE],
    );
    await pool.query(
      `insert into public.applicant_zvoove_export_attempts
         (applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id, initiated_by, status, scope, resolved_at)
       select $1, l.personalnummer, 'candidate', '300000004', null, 'success', 'full', now() from public.zvoove_links l where l.applicant_id = $1`,
      [id],
    );
    await markExportedForLohn(pool, id);
    const exportId = randomUUID();
    await withReplica(async (q) => {
      await q(
        `insert into public.belehrung_osh_exports (id, submission_id, applicant_id, training, valid_from, valid_to, status)
         values ($1, $2, $3, 'sicherheit', '2026-11-18', '2027-11-18', $4)`,
        [exportId, randomUUID(), id, status],
      );
    });
    return { applicantId: id, exportId };
  }

  const row = async (exportId: string) =>
    (await pool.query(`select status, block_reason, blocked_at from public.belehrung_osh_exports where id = $1`, [exportId])).rows[0];

  describe("persistent identity-block reason", () => {
    test("noting a block keeps the status, records the closed reason once, and clearing removes it", async () => {
      const { exportId } = await employeeWithRow();
      expect((await client.rpc("internal_belehrung_osh_note_block", { p_export_id: exportId, p_reason: "identity_mismatch" })).error).toBeNull();
      const first = await row(exportId);
      expect(first).toMatchObject({ status: "pending", block_reason: "identity_mismatch" });
      expect(first.blocked_at).not.toBeNull();
      // the same reason again changes nothing (the first-seen time is kept)
      await client.rpc("internal_belehrung_osh_note_block", { p_export_id: exportId, p_reason: "identity_mismatch" });
      expect((await row(exportId)).blocked_at).toEqual(first.blocked_at);
      await client.rpc("internal_belehrung_osh_clear_block", { p_export_id: exportId });
      expect(await row(exportId)).toMatchObject({ status: "pending", block_reason: null, blocked_at: null });
    });

    test("only a closed reason is accepted, and only waiting rows can be blocked", async () => {
      const waiting = await employeeWithRow();
      const bad = await client.rpc("internal_belehrung_osh_note_block", { p_export_id: waiting.exportId, p_reason: "anything else" });
      expect(bad.error?.code).toBe("P0004");
      const recon = await employeeWithRow();
      await pool.query(`update public.belehrung_osh_exports set status = 'reconciliation_required' where id = $1`, [recon.exportId]);
      await client.rpc("internal_belehrung_osh_note_block", { p_export_id: recon.exportId, p_reason: "identity_unverified" });
      expect((await row(recon.exportId)).block_reason).toBeNull();
    });

    test("the table check refuses a half-set pair", async () => {
      const { exportId } = await employeeWithRow();
      const err = await pool.query(`update public.belehrung_osh_exports set block_reason = 'identity_mismatch' where id = $1`, [exportId]).catch((e) => e);
      expect(err.code).toBe("23514");
    });
  });

  describe("branch-scoped Office reads", () => {
    test("authorize returns only rows of the branch's confirmed exports; other branches and unknown ids are absent", async () => {
      const { exportId } = await employeeWithRow();
      const ok = await client.rpc("office_authorize_belehrung_osh_exports", { p_office_branch: "Mannheim", p_export_ids: [exportId, randomUUID()] });
      expect(ok.error).toBeNull();
      expect((ok.data as { export_id: string }[]).map((r) => r.export_id)).toEqual([exportId]);
      const other = await client.rpc("office_authorize_belehrung_osh_exports", { p_office_branch: "Hannover", p_export_ids: [exportId] });
      expect(other.error).toBeNull();
      expect(other.data).toEqual([]);
    });

    test("input is validated: missing branch or ids, and an oversized list", async () => {
      expect((await client.rpc("office_authorize_belehrung_osh_exports", { p_office_branch: null, p_export_ids: [] })).error?.code).toBe("P0004");
      const many = Array.from({ length: 101 }, () => randomUUID());
      expect((await client.rpc("office_authorize_belehrung_osh_exports", { p_office_branch: "Mannheim", p_export_ids: many })).error?.code).toBe("P0004");
    });

    test("the list shows the branch's open rows with the block reason and never exported rows or another branch", async () => {
      const open = await employeeWithRow();
      const done = await employeeWithRow();
      await pool.query(`update public.belehrung_osh_exports set status = 'exported', zvoove_osh_id = 7, exported_at = now() where id = $1`, [done.exportId]);
      await client.rpc("internal_belehrung_osh_note_block", { p_export_id: open.exportId, p_reason: "identity_unverified" });
      const mine = await client.rpc("office_list_belehrung_osh_exports", { p_office_branch: "Mannheim" });
      expect(mine.error).toBeNull();
      const ids = (mine.data as { export_id: string; block_reason: string | null }[]);
      expect(ids.find((r) => r.export_id === open.exportId)?.block_reason).toBe("identity_unverified");
      expect(ids.some((r) => r.export_id === done.exportId)).toBe(false);
      const other = await client.rpc("office_list_belehrung_osh_exports", { p_office_branch: "Hannover" });
      expect((other.data as { export_id: string }[]).some((r) => r.export_id === open.exportId)).toBe(false);
    });
  });

  describe("manual audit", () => {
    const event = (batch: string, exportId: string, over: Record<string, unknown> = {}) =>
      client.rpc("internal_belehrung_osh_record_manual_event", {
        p_batch_id: batch, p_export_id: exportId, p_branch: "Mannheim", p_actor_office_user_id: ACTOR, p_action: "export", p_outcome: "exported", ...over,
      });

    test("records who/what/outcome per record, and the rows are immutable", async () => {
      const { exportId } = await employeeWithRow();
      const batch = randomUUID();
      expect((await event(batch, exportId)).error).toBeNull();
      const rows = (await pool.query(`select * from public.belehrung_osh_manual_events where batch_id = $1`, [batch])).rows;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ export_id: exportId, branch: "Mannheim", actor_office_user_id: ACTOR, action: "export", outcome: "exported" });
      for (const sql of [
        `update public.belehrung_osh_manual_events set outcome = 'failed' where batch_id = $1`,
        `delete from public.belehrung_osh_manual_events where batch_id = $1`,
      ]) {
        expect(((await pool.query(sql, [batch]).catch((e) => e)) as { code: string }).code).toBe("P0006");
      }
      expect(((await pool.query(`truncate public.belehrung_osh_manual_events`).catch((e) => e)) as { code: string }).code).toBe("P0006");
    });

    test("a branch that cannot see the record cannot audit it, and the vocabulary is closed", async () => {
      const { exportId } = await employeeWithRow();
      expect((await event(randomUUID(), exportId, { p_branch: "Hannover" })).error?.code).toBe("P0002");
      expect((await event(randomUUID(), exportId, { p_outcome: "whatever" })).error?.code).toBe("23514");
      expect((await event(randomUUID(), randomUUID())).error?.code).toBe("P0002");
    });
  });

  test("none of the new functions or the audit table is reachable by anon", async () => {
    const { exportId } = await employeeWithRow();
    for (const [fn, args] of [
      ["internal_belehrung_osh_note_block", { p_export_id: exportId, p_reason: "identity_mismatch" }],
      ["internal_belehrung_osh_clear_block", { p_export_id: exportId }],
      ["office_authorize_belehrung_osh_exports", { p_office_branch: "Mannheim", p_export_ids: [exportId] }],
      ["office_list_belehrung_osh_exports", { p_office_branch: "Mannheim" }],
    ] as const) {
      expect((await anon.rpc(fn, args as never)).error).not.toBeNull();
    }
    const table = await anon.from("belehrung_osh_manual_events").select("id");
    expect(table.error !== null || (table.data ?? []).length === 0).toBe(true);
    const write = await client.from("belehrung_osh_manual_events").insert({ batch_id: randomUUID() });
    expect(write.error?.code).toBe("42501");
  });
});
