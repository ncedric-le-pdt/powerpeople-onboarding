import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { createSyntheticApplicant } from "../../helpers/applicant-fixtures";
import { TestApplicantTracker } from "../../helpers/test-data";
import { expectRpcError } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)("belehrung_osh_exports ledger (BEL-P5)", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();

  beforeAll(() => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
  });

  /** Fixture rows only: triggers off so the fake video/question-set references and the immutability guard do not interfere. */
  async function withReplica<T>(fn: (q: (sql: string, params?: unknown[]) => Promise<unknown>) => Promise<T>): Promise<T> {
    const conn = await dbPool.connect();
    try {
      await conn.query(`set session_replication_role = replica`);
      return await fn((sql, params) => conn.query(sql, params));
    } finally {
      await conn.query(`reset session_replication_role`);
      conn.release();
    }
  }

  async function purge() {
    const ids = tracker.getTrackedApplicantIds();
    if (ids.length === 0) return;
    await withReplica(async (q) => {
      await q(`delete from public.belehrung_osh_exports where applicant_id = any($1::uuid[])`, [ids]);
      await q(`delete from public.belehrung_submissions where applicant_id = any($1::uuid[])`, [ids]);
      await q(`delete from public.belehrung_cycles where applicant_id = any($1::uuid[])`, [ids]);
    });
  }

  afterEach(async () => {
    await purge();
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await dbPool.end();
  });

  /** A submission whose Sicherheit passed 2026-11-18 (renewal 2027-11-18) and Folgebelehrung 2026-11-19 (2027-11-19). */
  async function submission(): Promise<{ applicantId: string; submissionId: string }> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    const cycleId = randomUUID();
    const submissionId = randomUUID();
    await withReplica(async (q) => {
      await q(
        `insert into public.belehrung_cycles
           (id, applicant_id, cycle_number, origin, status, period_start, folgebelehrung_completed_at,
            sicherheitsbelehrung_completed_at, submitted_at, next_renewal_due_on)
         values ($1, $2, 1, 'initial', 'submitted', '2026-11-18', now(), now(), now(), '2027-11-18')`,
        [cycleId, applicantId],
      );
      await q(
        `insert into public.belehrung_submissions
           (id, cycle_id, applicant_id, confirmation_text_version, confirmation_text,
            sicherheit_video_id, sicherheit_question_set_id, sicherheit_video_ended_at, sicherheit_passed_at, sicherheit_renewal_due_on,
            folgebelehrung_video_id, folgebelehrung_question_set_id, folgebelehrung_video_ended_at, folgebelehrung_passed_at, folgebelehrung_renewal_due_on)
         values ($1, $2, $3, 'v', 't',
            $4, $5, '2026-11-18T10:00:00Z', '2026-11-18T10:05:00Z', '2027-11-18',
            $6, $7, '2026-11-19T10:00:00Z', '2026-11-19T10:05:00Z', '2027-11-19')`,
        [submissionId, cycleId, applicantId, randomUUID(), randomUUID(), randomUUID(), randomUUID()],
      );
    });
    return { applicantId, submissionId };
  }

  const rowsFor = async (submissionId: string) =>
    (await dbPool.query(`select *, to_char(valid_from, 'YYYY-MM-DD') as vf, to_char(valid_to, 'YYYY-MM-DD') as vt from public.belehrung_osh_exports where submission_id = $1 order by training`, [submissionId])).rows;

  const FP = "a".repeat(64);
  const claim = (id: string, maxAttempts = 5) =>
    client.rpc("internal_belehrung_osh_claim", {
      p_export_id: id, p_osh_type: "safety", p_osh_key: "4", p_zvoove_employee_id: "100006887",
      p_request_fingerprint: FP, p_max_attempts: maxAttempts,
    });

  test("enqueue creates one pending row per training with pass date and renewal date, and is idempotent", async () => {
    const { submissionId } = await submission();
    const first = await client.rpc("internal_belehrung_osh_enqueue");
    expect(first.error).toBeNull();
    const rows = await rowsFor(submissionId);
    expect(rows.map((r) => [r.training, r.status, r.vf, r.vt])).toEqual([
      ["folgebelehrung", "pending", "2026-11-19", "2027-11-19"],
      ["sicherheit", "pending", "2026-11-18", "2027-11-18"],
    ]);
    await client.rpc("internal_belehrung_osh_enqueue");
    expect(await rowsFor(submissionId)).toHaveLength(2);
  });

  test("the exported validity is the annual (12-month) renewal of the submission for BOTH trainings", async () => {
    const { submissionId } = await submission();
    await client.rpc("internal_belehrung_osh_enqueue");
    const rows = await dbPool.query(
      `select training, (valid_to = (valid_from + interval '12 months')::date) as annual
         from public.belehrung_osh_exports where submission_id = $1 order by training`,
      [submissionId],
    );
    expect(rows.rows).toEqual([
      { training: "folgebelehrung", annual: true },
      { training: "sicherheit", annual: true },
    ]);
  });

  test("a duplicate (submission, training) cannot be recorded, and the table is not directly writable", async () => {
    const { applicantId, submissionId } = await submission();
    await client.rpc("internal_belehrung_osh_enqueue");
    const dup = await dbPool
      .query(
        `insert into public.belehrung_osh_exports (submission_id, applicant_id, training, valid_from, valid_to)
         values ($1, $2, 'sicherheit', '2026-11-18', '2027-11-18')`,
        [submissionId, applicantId],
      )
      .catch((e) => e);
    expect(dup.code).toBe("23505");
    const direct = await client.from("belehrung_osh_exports").insert({
      submission_id: submissionId, applicant_id: applicantId, training: "sicherheit", valid_from: "2026-11-18", valid_to: "2027-11-18",
    });
    expect(direct.error?.code).toBe("42501");
    expect((await client.from("belehrung_osh_exports").update({ status: "exported" }).eq("submission_id", submissionId)).error?.code).toBe("42501");
  });

  test("claim is atomic: the second claim gets nothing; invalid input is rejected", async () => {
    const { submissionId } = await submission();
    await client.rpc("internal_belehrung_osh_enqueue");
    const id = (await rowsFor(submissionId))[0].id;
    const a = await claim(id);
    expect(a.data).toHaveLength(1);
    expect((await claim(id)).data).toEqual([]);
    const row = (await rowsFor(submissionId)).find((r) => r.id === id);
    expect(row).toMatchObject({ status: "in_flight", attempts: 1, osh_key: "4", zvoove_employee_id: "100006887", request_fingerprint: FP });
    expectRpcError(await client.rpc("internal_belehrung_osh_claim", {
      p_export_id: id, p_osh_type: "safety", p_osh_key: "12345678901", p_zvoove_employee_id: "1", p_request_fingerprint: FP, p_max_attempts: 5,
    }), "P0004");
  });

  test("finalize needs the matching token, records the zvoove id once", async () => {
    const { submissionId } = await submission();
    await client.rpc("internal_belehrung_osh_enqueue");
    const id = (await rowsFor(submissionId))[0].id;
    const token = (await claim(id)).data[0].claim_token as string;
    expectRpcError(await client.rpc("internal_belehrung_osh_finalize", { p_export_id: id, p_claim_token: randomUUID(), p_zvoove_osh_id: 5 }), "P0003");
    expectRpcError(await client.rpc("internal_belehrung_osh_finalize", { p_export_id: id, p_claim_token: null, p_zvoove_osh_id: 5 }), "P0003");
    expect((await client.rpc("internal_belehrung_osh_finalize", { p_export_id: id, p_claim_token: token, p_zvoove_osh_id: 5 })).error).toBeNull();
    const row = (await rowsFor(submissionId)).find((r) => r.id === id);
    expect(row).toMatchObject({ status: "exported", zvoove_osh_id: 5, claim_token: null });
    expect(row.exported_at).toBeTruthy();
    expectRpcError(await client.rpc("internal_belehrung_osh_finalize", { p_export_id: id, p_claim_token: token, p_zvoove_osh_id: 6 }), "P0003");
    expect((await claim(id)).data).toEqual([]);
  });

  test("failed rows are retried only while attempts remain; reconciliation_required is never re-claimed", async () => {
    const { submissionId } = await submission();
    await client.rpc("internal_belehrung_osh_enqueue");
    const [a, b] = await rowsFor(submissionId);
    const tokenA = (await claim(a.id)).data[0].claim_token as string;
    expect((await client.rpc("internal_belehrung_osh_fail", { p_export_id: a.id, p_claim_token: tokenA, p_status: "failed", p_error_code: "preread_timeout" })).error).toBeNull();
    expect((await claim(a.id, 1)).data).toEqual([]); // attempts (1) >= max (1)
    expect((await claim(a.id, 2)).data).toHaveLength(1); // retry allowed

    const tokenB = (await claim(b.id)).data[0].claim_token as string;
    expectRpcError(await client.rpc("internal_belehrung_osh_fail", { p_export_id: b.id, p_claim_token: randomUUID(), p_status: "failed", p_error_code: "x" }), "P0003");
    expect((await client.rpc("internal_belehrung_osh_fail", { p_export_id: b.id, p_claim_token: tokenB, p_status: "reconciliation_required", p_error_code: "ambiguous_write" })).error).toBeNull();
    expect((await claim(b.id, 99)).data).toEqual([]);
    // An exact remote match (no token) resolves it.
    expect((await client.rpc("internal_belehrung_osh_finalize", { p_export_id: b.id, p_claim_token: null, p_zvoove_osh_id: 8 })).error).toBeNull();
    expect((await rowsFor(submissionId)).find((r) => r.id === b.id)).toMatchObject({ status: "exported", zvoove_osh_id: 8 });
  });

  test("a stale in-flight claim becomes reconciliation_required, never claimable; a fresh one is untouched", async () => {
    const { submissionId } = await submission();
    await client.rpc("internal_belehrung_osh_enqueue");
    const [a, b] = await rowsFor(submissionId);
    await claim(a.id);
    await claim(b.id);
    await dbPool.query(`update public.belehrung_osh_exports set claimed_at = now() - interval '30 minutes' where id = $1`, [a.id]);
    const swept = await client.rpc("internal_belehrung_osh_sweep_stale", { p_stale_minutes: 10 });
    expect(swept.data).toBeGreaterThanOrEqual(1);
    const rows = await rowsFor(submissionId);
    expect(rows.find((r) => r.id === a.id)).toMatchObject({ status: "reconciliation_required", last_error_code: "stale_claim", claim_token: null });
    expect(rows.find((r) => r.id === b.id)).toMatchObject({ status: "in_flight" });
    expect((await claim(a.id, 99)).data).toEqual([]);
  });

  test("anon cannot read or call anything", async () => {
    const anon = createTestAnonClient();
    expect((await anon.from("belehrung_osh_exports").select("id")).error?.code).toBe("42501");
    expect((await anon.rpc("internal_belehrung_osh_enqueue")).error?.code).toBe("42501");
  });
});
