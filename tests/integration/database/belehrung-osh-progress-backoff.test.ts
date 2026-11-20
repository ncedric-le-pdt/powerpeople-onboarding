import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { createSyntheticApplicant } from "../../helpers/applicant-fixtures";
import { createSubmittedApplicant } from "../../helpers/receipt-fixtures";
import { TestApplicantTracker } from "../../helpers/test-data";
import { expectRpcError } from "../../helpers/rpc";

// Migration 20261120180000: retry backoff, the fair-rotation marker and the guarded link sync of the OSH export.
const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const OFFICE = 910506;

describe.skipIf(!hasIsolatedTestEnvironment)("OSH export progress, backoff and link sync", () => {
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

  async function withReplica<T>(fn: (q: (sql: string, params?: unknown[]) => Promise<unknown>) => Promise<T>): Promise<T> {
    const conn = await pool.connect();
    try {
      await conn.query(`set session_replication_role = replica`);
      return await fn((sql, params) => conn.query(sql, params));
    } finally {
      await conn.query(`reset session_replication_role`);
      conn.release();
    }
  }

  afterEach(async () => {
    const ids = tracker.getTrackedApplicantIds();
    if (ids.length > 0) {
      await withReplica(async (q) => {
        await q(`delete from public.belehrung_osh_exports where applicant_id = any($1::uuid[])`, [ids]);
        await q(`delete from public.belehrung_submissions where applicant_id = any($1::uuid[])`, [ids]);
        await q(`delete from public.belehrung_cycles where applicant_id = any($1::uuid[])`, [ids]);
      });
    }
    await tracker.cleanup(client, pool);
  });

  afterAll(async () => {
    await pool.query(`delete from public.zvoove_office_branches where zvoove_office_id = $1`, [OFFICE]);
    await pool.end();
  });

  async function exportRow(): Promise<{ applicantId: string; id: string }> {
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
    await client.rpc("internal_belehrung_osh_enqueue");
    const row = (await pool.query(`select id from public.belehrung_osh_exports where submission_id = $1 order by training limit 1`, [submissionId])).rows[0];
    return { applicantId, id: row.id as string };
  }

  const FP = "b".repeat(64);
  const claim = (id: string) =>
    client.rpc("internal_belehrung_osh_claim", {
      p_export_id: id, p_osh_type: "safety", p_osh_key: "4", p_zvoove_employee_id: "100006887", p_request_fingerprint: FP, p_max_attempts: 6,
    });
  const row = async (id: string) => (await pool.query(`select * from public.belehrung_osh_exports where id = $1`, [id])).rows[0];
  const failIt = async (id: string, status = "failed") => {
    const token = (await claim(id)).data[0].claim_token as string;
    return client.rpc("internal_belehrung_osh_fail", { p_export_id: id, p_claim_token: token, p_status: status, p_error_code: "preread_timeout" });
  };
  const minutesUntilNext = async (id: string) =>
    Number((await pool.query(`select extract(epoch from (next_attempt_at - now())) / 60 as m from public.belehrung_osh_exports where id = $1`, [id])).rows[0].m);

  test("a failed attempt schedules the next one with growing backoff: 5 min, 15 min, 1 h, 3 h, 6 h", async () => {
    const { id } = await exportRow();
    const expected = [5, 15, 60, 180, 360, 360];
    for (const minutes of expected) {
      expect((await failIt(id)).error).toBeNull();
      expect(Math.round(await minutesUntilNext(id))).toBe(minutes);
      expect((await row(id)).status).toBe("failed");
    }
  });

  test("an uncertain outcome has no retry time (it is never retried automatically)", async () => {
    const { id } = await exportRow();
    expect((await failIt(id, "reconciliation_required")).error).toBeNull();
    const r = await row(id);
    expect(r.status).toBe("reconciliation_required");
    expect(r.next_attempt_at).toBeNull();
  });

  test("the claim itself does not look at the backoff, so a manual retry stays possible", async () => {
    const { id } = await exportRow();
    await failIt(id);
    expect((await claim(id)).data).toHaveLength(1);
  });

  test("mark_checked touches only waiting rows and only those named", async () => {
    const a = await exportRow();
    const b = await exportRow();
    const c = await exportRow();
    await failIt(c.id, "reconciliation_required");
    const res = await client.rpc("internal_belehrung_osh_mark_checked", { p_export_ids: [a.id, c.id] });
    expect(res.error).toBeNull();
    expect(res.data).toBe(1);
    expect((await row(a.id)).last_checked_at).not.toBeNull();
    expect((await row(b.id)).last_checked_at).toBeNull();
    expect((await row(c.id)).last_checked_at).toBeNull();
  });

  test("the queue order puts never-examined rows first, then the least recently examined", async () => {
    const a = await exportRow();
    const b = await exportRow();
    await client.rpc("internal_belehrung_osh_mark_checked", { p_export_ids: [a.id] });
    const { data } = await client
      .from("belehrung_osh_exports")
      .select("id")
      .in("id", [a.id, b.id])
      .order("last_checked_at", { ascending: true, nullsFirst: true })
      .order("created_at", { ascending: true });
    expect(data?.map((r) => r.id)).toEqual([b.id, a.id]);
  });

  test("mark_checked rejects an oversized list", async () => {
    expectRpcError(
      await client.rpc("internal_belehrung_osh_mark_checked", { p_export_ids: Array.from({ length: 201 }, () => randomUUID()) }),
      "P0004",
    );
  });

  describe("sync_link_employee", () => {
    async function link(type: "candidate" | "employee", resourceId = "300000010", claimed = false) {
      const { applicantId } = await createSubmittedApplicant(client, tracker);
      await pool.query(
        `insert into public.zvoove_links (applicant_id, personalnummer, personalnummer_source, resource_type, zvoove_resource_id, zvoove_office_id, branch, export_claim_token, export_claimed_at)
         values ($1, $2, 'candidate_id', $3, $4, $5, 'Mannheim', $6, $7)`,
        [applicantId, `sl-${randomUUID()}`, type, resourceId, OFFICE, claimed ? randomUUID() : null, claimed ? new Date() : null],
      );
      return applicantId;
    }
    const typeOf = async (applicantId: string) =>
      (await pool.query(`select resource_type, zvoove_resource_id from public.zvoove_links where applicant_id = $1`, [applicantId])).rows[0];

    test("candidate -> employee for exactly the verified id", async () => {
      const applicantId = await link("candidate");
      const res = await client.rpc("internal_belehrung_osh_sync_link_employee", { p_applicant_id: applicantId, p_zvoove_resource_id: "300000010" });
      expect(res.error).toBeNull();
      expect(res.data).toBe(true);
      expect(await typeOf(applicantId)).toEqual({ resource_type: "employee", zvoove_resource_id: "300000010" });
    });

    test("a different resource id (a link corrected meanwhile) is left alone", async () => {
      const applicantId = await link("candidate");
      const res = await client.rpc("internal_belehrung_osh_sync_link_employee", { p_applicant_id: applicantId, p_zvoove_resource_id: "300000011" });
      expect(res.data).toBe(false);
      expect((await typeOf(applicantId)).resource_type).toBe("candidate");
    });

    test("never the reverse direction and never while an Office export holds the link", async () => {
      const employee = await link("employee");
      expect((await client.rpc("internal_belehrung_osh_sync_link_employee", { p_applicant_id: employee, p_zvoove_resource_id: "300000010" })).data).toBe(false);
      const claimed = await link("candidate", "300000010", true);
      expect((await client.rpc("internal_belehrung_osh_sync_link_employee", { p_applicant_id: claimed, p_zvoove_resource_id: "300000010" })).data).toBe(false);
      expect((await typeOf(claimed)).resource_type).toBe("candidate");
    });

    test("an invalid id is rejected", async () => {
      const applicantId = await link("candidate");
      expectRpcError(await client.rpc("internal_belehrung_osh_sync_link_employee", { p_applicant_id: applicantId, p_zvoove_resource_id: "abc" }), "P0004");
    });
  });

  test("the new functions are not callable by anon", async () => {
    const res = await anon.rpc("internal_belehrung_osh_mark_checked", { p_export_ids: [] });
    expect(res.error).not.toBeNull();
    const res2 = await anon.rpc("internal_belehrung_osh_sync_link_employee", { p_applicant_id: randomUUID(), p_zvoove_resource_id: "1" });
    expect(res2.error).not.toBeNull();
  });
});
