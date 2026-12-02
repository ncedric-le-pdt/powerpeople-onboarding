import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool, PoolClient } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { cleanupDashboardData, seedDashboardApplicant } from "../../helpers/belehrungen-dashboard-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { ensureTestAdminUser } from "../../helpers/admin-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import type { Branch } from "@/lib/data/branches";

// Manual resolution of Belehrungen transfer errors (20261205120000): authorization, branch scope, mandatory
// reason, list and counter, audit, no false export, no retry, stale recovery, concurrency with the worker.
// Own branch (Hannover) and office id so the exact count assertions are not disturbed by other files.

const OFFICE_ID = 910501;
const BRANCH: Branch = "Hannover";
const OTHER_BRANCH: Branch = "Berlin";
const OTHER_OFFICE_ID = 910502;
const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type ListPage = { items: Array<Record<string, unknown>>; total_count: number | string };

describe.skipIf(!hasIsolatedTestEnvironment)("Belehrungen transfer error resolution", () => {
  let client: SupabaseClient;
  let anon: SupabaseClient;
  let pool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const adminEmail = generateSyntheticOfficeEmail();
  const lohnEmail = generateSyntheticLohnEmail();
  let officeUserId: string;
  let adminUserId: string;
  let lohnUserId: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    anon = createTestAnonClient();
    pool = createTestDatabasePool();
    for (const [office, branch] of [[OFFICE_ID, BRANCH], [OTHER_OFFICE_ID, OTHER_BRANCH]] as const) {
      await pool.query(`insert into public.zvoove_office_branches (zvoove_office_id, branch) values ($1, $2) on conflict do nothing`, [office, branch]);
    }
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", fullName: "Office Tester", branch: BRANCH })).userId;
    adminUserId = (await ensureTestAdminUser(client, pool, { email: adminEmail, password: "Test-Password-1!", fullName: "Admin Tester" })).userId;
    lohnUserId = (await ensureTestLohnUser(client, { email: lohnEmail, password: "Test-Password-1!", branch: BRANCH })).userId;
  });

  async function withReplica<T>(fn: (q: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>) => Promise<T>): Promise<T> {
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
        await q(`delete from public.belehrung_transfer_resolutions where applicant_id = any($1::uuid[])`, [ids]);
        await q(`delete from public.belehrung_completion_exports where applicant_id = any($1::uuid[])`, [ids]);
        await q(`delete from public.belehrung_completion_documents where applicant_id = any($1::uuid[])`, [ids]);
      });
      await cleanupDashboardData(pool, ids);
    }
    await tracker.cleanup(client, pool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestOfficeUser(client, adminEmail);
    await deleteTestLohnUser(client, lohnEmail);
    await pool.query(`delete from public.zvoove_office_branches where zvoove_office_id in ($1, $2)`, [OFFICE_ID, OTHER_OFFICE_ID]);
    await pool.end();
  });

  const seed = () => seedDashboardApplicant(client, pool, tracker, { branch: BRANCH, zvooveOfficeId: OFFICE_ID, state: "reconciliation" });

  async function oshRows(applicantId: string) {
    return (await pool.query(`select id, training, status, attempts, last_error_code, zvoove_osh_id, exported_at, claim_token from public.belehrung_osh_exports where applicant_id = $1 order by training`, [applicantId])).rows;
  }
  /** The 'sicherheit' row seeded as reconciliation_required (last_error_code duplicate_remote_records). */
  async function reconRow(applicantId: string) {
    return (await oshRows(applicantId)).find((r) => r.training === "sicherheit")!;
  }

  async function addCompletionExport(applicantId: string, status: string, extra: { blockReason?: string; errorCode?: string; attempts?: number } = {}) {
    const submission = (await pool.query(`select id from public.belehrung_submissions where applicant_id = $1`, [applicantId])).rows[0].id as string;
    const documentId = randomUUID();
    const exportId = randomUUID();
    await withReplica(async (q) => {
      await q(`insert into public.belehrung_completion_documents (id, submission_id, applicant_id, status) values ($1, $2, $3, 'pending')`, [documentId, submission, applicantId]);
      await q(
        `insert into public.belehrung_completion_exports (id, document_id, submission_id, applicant_id, pdf_sha256, byte_size, status, block_reason, last_error_code, attempts)
         values ($1, $2, $3, $4, repeat('a', 64), 100, $5, $6, $7, $8)`,
        [exportId, documentId, submission, applicantId, status, extra.blockReason ?? null, extra.errorCode ?? null, extra.attempts ?? 1],
      );
    });
    return exportId;
  }

  const resolve = (args: { kind?: string; exportId: string; reason?: string; user?: string; branch?: Branch }) =>
    client.rpc("office_resolve_belehrung_transfer_error", {
      p_kind: args.kind ?? "osh",
      p_export_id: args.exportId,
      p_reason: args.reason ?? "In zvoove manuell geprüft und eingetragen",
      p_office_user_id: args.user ?? adminUserId,
      p_office_branch: args.branch ?? BRANCH,
    });

  const errorList = async (branch: Branch = BRANCH) =>
    (expectRpcSuccess(await client.rpc("office_list_belehrungen", { p_view: "osh_fehler", p_page: 1, p_page_size: 100, p_office_branch: branch })) as ListPage[])[0];
  const counter = async (branch: Branch = BRANCH) =>
    (expectRpcSuccess(await client.rpc("office_get_belehrungen_summary", { p_office_branch: branch })) as Array<Record<string, number | string>>)[0].count_osh_fehler;

  const cleanCounter = async () => Number(await counter());

  test("an Administrator resolves an OSH error: it leaves the list and the counter, the original error and the other records stay", async () => {
    const { applicantId } = await seed();
    const before = await cleanCounter();
    const row = await reconRow(applicantId);
    expect((await errorList()).items.some((i) => i.export_id === row.id && i.kind === "osh")).toBe(true);

    const result = expectRpcSuccess(await resolve({ exportId: row.id as string })) as Array<{ outcome: string }>;
    expect(result[0].outcome).toBe("resolved");

    const after = await reconRow(applicantId);
    expect(after).toMatchObject({ status: "manually_resolved", attempts: row.attempts, last_error_code: "duplicate_remote_records", zvoove_osh_id: null, exported_at: null, claim_token: null });
    expect((await errorList()).items.some((i) => i.export_id === row.id)).toBe(false);
    expect(await cleanCounter()).toBe(before - 1);
    // the other training of the same person is untouched
    expect((await oshRows(applicantId)).find((r) => r.training === "folgebelehrung")).toMatchObject({ status: "pending", attempts: 0 });

    const audit = (await pool.query(`select * from public.belehrung_transfer_resolutions where osh_export_id = $1`, [row.id])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      kind: "osh", resolved_by: adminUserId, branch: BRANCH, previous_status: "reconciliation_required",
      previous_problem_reason: "reconciliation_required", previous_error_code: "duplicate_remote_records", previous_attempts: 1,
      reason: "In zvoove manuell geprüft und eingetragen",
    });
    expect(audit[0].resolved_at).toBeTruthy();
  });

  test("resolving a transfer neither exports it nor changes the applicant's operational outcome", async () => {
    const { applicantId } = await seed();
    const row = await reconRow(applicantId);
    await resolve({ exportId: row.id as string });
    const outcome = await pool.query(`select 1 from public.applicant_operational_outcomes where applicant_id = $1`, [applicantId]);
    expect(outcome.rowCount).toBe(0);
    const exported = await pool.query(`select count(*)::int as n from public.belehrung_osh_exports where applicant_id = $1 and status = 'exported'`, [applicantId]);
    expect(exported.rows[0].n).toBe(0);
  });

  test("ordinary and Office accounts, anon and authenticated roles cannot resolve", async () => {
    const { applicantId } = await seed();
    const row = await reconRow(applicantId);
    expectRpcError(await resolve({ exportId: row.id as string, user: officeUserId }), "42501");
    expectRpcError(await resolve({ exportId: row.id as string, user: lohnUserId }), "42501");
    expectRpcError(await resolve({ exportId: row.id as string, user: randomUUID() }), "42501");
    const viaAnon = await anon.rpc("office_resolve_belehrung_transfer_error", {
      p_kind: "osh", p_export_id: row.id, p_reason: "x", p_office_user_id: adminUserId, p_office_branch: BRANCH,
    });
    expect(viaAnon.error).not.toBeNull();
    expect((await reconRow(applicantId)).status).toBe("reconciliation_required");
    expect((await pool.query(`select 1 from public.belehrung_transfer_resolutions where osh_export_id = $1`, [row.id])).rowCount).toBe(0);
  });

  test("removing the Administrator's account later does not touch the immutable audit", async () => {
    const { applicantId } = await seed();
    const row = await reconRow(applicantId);
    const email = generateSyntheticOfficeEmail();
    const temp = await ensureTestAdminUser(client, pool, { email, password: "Test-Password-1!", fullName: "Temp Admin" });
    await resolve({ exportId: row.id as string, user: temp.userId });
    await deleteTestOfficeUser(client, email);
    const audit = (await pool.query(`select resolved_by from public.belehrung_transfer_resolutions where osh_export_id = $1`, [row.id])).rows;
    expect(audit).toEqual([{ resolved_by: temp.userId }]);
  });

  test("a deactivated Administrator is refused", async () => {
    const { applicantId } = await seed();
    const row = await reconRow(applicantId);
    await pool.query(`update public.office_users set deactivated_at = now() where id = $1`, [adminUserId]);
    try {
      expectRpcError(await resolve({ exportId: row.id as string }), "42501");
    } finally {
      await pool.query(`update public.office_users set deactivated_at = null where id = $1`, [adminUserId]);
    }
  });

  test("branch isolation: another branch's record looks like an unknown id, and counts stay separate", async () => {
    const { applicantId } = await seed();
    const row = await reconRow(applicantId);
    expectRpcError(await resolve({ exportId: row.id as string, branch: OTHER_BRANCH }), "P0002");
    expectRpcError(await resolve({ exportId: randomUUID() }), "P0002");
    expect((await reconRow(applicantId)).status).toBe("reconciliation_required");
    expect((await errorList(OTHER_BRANCH)).items.some((i) => i.export_id === row.id)).toBe(false);
  });

  test("the reason is mandatory (empty, blank, too long) and nothing changes without it", async () => {
    const { applicantId } = await seed();
    const row = await reconRow(applicantId);
    expectRpcError(await resolve({ exportId: row.id as string, reason: "" }), "P0004");
    expectRpcError(await resolve({ exportId: row.id as string, reason: "   \n " }), "P0004");
    expectRpcError(await resolve({ exportId: row.id as string, reason: "x".repeat(501) }), "P0004");
    expectRpcError(await resolve({ exportId: row.id as string, kind: "other" }), "P0004");
    expect((await reconRow(applicantId)).status).toBe("reconciliation_required");
  });

  test("ordinary pending, exported, in-flight and already resolved records are not resolvable", async () => {
    const { applicantId } = await seed();
    const rows = await oshRows(applicantId);
    const pending = rows.find((r) => r.training === "folgebelehrung")!; // waiting for the employee: processing normally
    const out = async (id: string) => (expectRpcSuccess(await resolve({ exportId: id })) as Array<{ outcome: string }>)[0].outcome;
    expect(await out(pending.id as string)).toBe("not_resolvable");
    expect((await oshRows(applicantId)).find((r) => r.id === pending.id)!.status).toBe("pending");

    const recon = rows.find((r) => r.training === "sicherheit")!;
    // in flight
    await pool.query(`update public.belehrung_osh_exports set status = 'in_flight', claim_token = gen_random_uuid(), claimed_at = now() where id = $1`, [recon.id]);
    expect(await out(recon.id as string)).toBe("not_resolvable");
    // exported
    await pool.query(`update public.belehrung_osh_exports set status = 'exported', claim_token = null, claimed_at = null, zvoove_osh_id = 5, exported_at = now() where id = $1`, [recon.id]);
    expect(await out(recon.id as string)).toBe("not_resolvable");
    expect((await reconRow(applicantId)).status).toBe("exported");
    // resolved twice
    await pool.query(`update public.belehrung_osh_exports set status = 'failed', zvoove_osh_id = null, exported_at = null, last_error_code = 'preread_http_500' where id = $1`, [recon.id]);
    expect(await out(recon.id as string)).toBe("resolved");
    expect(await out(recon.id as string)).toBe("not_resolvable");
    expect((await pool.query(`select count(*)::int as n from public.belehrung_transfer_resolutions where osh_export_id = $1`, [recon.id])).rows[0].n).toBe(1);
  });

  test("failed and blocked-pending OSH records are resolvable; the block reason is preserved", async () => {
    const { applicantId } = await seed();
    const rows = await oshRows(applicantId);
    const pending = rows.find((r) => r.training === "folgebelehrung")!;
    await pool.query(`update public.belehrung_osh_exports set block_reason = 'identity_mismatch', blocked_at = now() where id = $1`, [pending.id]);
    const listed = (await errorList()).items.find((i) => i.export_id === pending.id);
    expect(listed).toBeDefined(); // a blocked pending record is an error row
    const result = expectRpcSuccess(await resolve({ exportId: pending.id as string })) as Array<{ outcome: string }>;
    expect(result[0].outcome).toBe("resolved");
    const state = (await pool.query(`select status, block_reason from public.belehrung_osh_exports where id = $1`, [pending.id])).rows[0];
    expect(state).toMatchObject({ status: "manually_resolved", block_reason: "identity_mismatch" });
  });

  test("a resolved record is never claimed, finalized, failed, swept or reconciled again", async () => {
    const { applicantId } = await seed();
    const row = await reconRow(applicantId);
    await resolve({ exportId: row.id as string });
    const fp = "a".repeat(64);
    const claim = await client.rpc("internal_belehrung_osh_claim", { p_export_id: row.id, p_osh_type: "safety", p_osh_key: "S", p_zvoove_employee_id: "1", p_request_fingerprint: fp, p_max_attempts: 5 });
    expect(claim.data ?? []).toEqual([]);
    expectRpcError(await client.rpc("internal_belehrung_osh_finalize", { p_export_id: row.id, p_claim_token: null, p_zvoove_osh_id: 9 }), "P0003");
    expectRpcError(await client.rpc("internal_belehrung_osh_finalize", { p_export_id: row.id, p_claim_token: randomUUID(), p_zvoove_osh_id: 9 }), "P0003");
    expectRpcError(await client.rpc("internal_belehrung_osh_fail", { p_export_id: row.id, p_claim_token: randomUUID(), p_status: "failed", p_error_code: "x" }), "P0003");
    await client.rpc("internal_belehrung_osh_sweep_stale", { p_stale_minutes: 1 });
    const markChecked = await client.rpc("internal_belehrung_osh_mark_checked", { p_export_ids: [row.id] });
    expect(markChecked.data).toBe(0);
    const after = await reconRow(applicantId);
    expect(after).toMatchObject({ status: "manually_resolved", attempts: row.attempts, last_error_code: "duplicate_remote_records", zvoove_osh_id: null });
  });

  test("completion-document transfer errors: listed with kind, resolvable, never retried", async () => {
    const { applicantId } = await seed();
    const failed = await addCompletionExport(applicantId, "failed", { errorCode: "zvoove_read_failed", attempts: 2 });
    const listed = (await errorList()).items.find((i) => i.export_id === failed);
    expect(listed).toMatchObject({ kind: "completion", training: null, status: "failed", reason: "export_failed", error_code: "zvoove_read_failed" });
    const before = await cleanCounter();
    expect((expectRpcSuccess(await resolve({ kind: "completion", exportId: failed })) as Array<{ outcome: string }>)[0].outcome).toBe("resolved");
    expect(await cleanCounter()).toBe(before - 1);
    const row = (await pool.query(`select status, attempts, last_error_code, zvoove_contact_id, exported_at from public.belehrung_completion_exports where id = $1`, [failed])).rows[0];
    expect(row).toMatchObject({ status: "manually_resolved", attempts: 2, last_error_code: "zvoove_read_failed", zvoove_contact_id: null, exported_at: null });
    // no automatic or manual retry
    const due = await client.rpc("internal_belehrung_cexp_list_due", { p_limit: 100, p_max_attempts: 99, p_max_reconcile_attempts: 99 });
    expect((due.data as Array<{ export_id: string }>).some((d) => d.export_id === failed)).toBe(false);
    const claim = await client.rpc("internal_belehrung_cexp_claim", { p_export_id: failed, p_mode: "upload", p_max_attempts: 99 });
    expect(claim.data ?? []).toEqual([]);
    const retry = await client.rpc("office_retry_belehrung_completion_export", { p_applicant_id: applicantId, p_office_branch: BRANCH });
    expect(retry.data).toBe("not_retryable");
    await client.rpc("internal_belehrung_cexp_sweep_stale", { p_stale_minutes: 1 });
    expect((await pool.query(`select status from public.belehrung_completion_exports where id = $1`, [failed])).rows[0].status).toBe("manually_resolved");
  });

  test("a blocked completion document keeps its block reason when resolved; exported and in-flight ones are refused", async () => {
    const a = await seed();
    const blocked = await addCompletionExport(a.applicantId, "blocked_identity", { blockReason: "identity_mismatch" });
    expect((await errorList()).items.find((i) => i.export_id === blocked)).toMatchObject({ kind: "completion", reason: "blocked", block_reason: "identity_mismatch" });
    expect((expectRpcSuccess(await resolve({ kind: "completion", exportId: blocked })) as Array<{ outcome: string }>)[0].outcome).toBe("resolved");
    expect((await pool.query(`select block_reason from public.belehrung_completion_exports where id = $1`, [blocked])).rows[0].block_reason).toBe("identity_mismatch");

    const b = await seed();
    const exported = await addCompletionExport(b.applicantId, "pending");
    await pool.query(`update public.belehrung_completion_exports set status = 'exported', zvoove_contact_id = 1, zvoove_contact_db_id = 1, exported_at = now() where id = $1`, [exported]);
    expect((expectRpcSuccess(await resolve({ kind: "completion", exportId: exported })) as Array<{ outcome: string }>)[0].outcome).toBe("not_resolvable");
    const c = await seed();
    const pendingOnly = await addCompletionExport(c.applicantId, "pending");
    expect((expectRpcSuccess(await resolve({ kind: "completion", exportId: pendingOnly })) as Array<{ outcome: string }>)[0].outcome).toBe("not_resolvable");
  });

  test("the audit is insert-only and a record resolves at most once", async () => {
    const { applicantId } = await seed();
    const row = await reconRow(applicantId);
    await resolve({ exportId: row.id as string });
    const upd = await pool.query(`update public.belehrung_transfer_resolutions set reason = 'x' where osh_export_id = $1`, [row.id]).catch((e) => e);
    expect(upd.code).toBe("P0006");
    const del = await pool.query(`delete from public.belehrung_transfer_resolutions where osh_export_id = $1`, [row.id]).catch((e) => e);
    expect(del.code).toBe("P0006");
    const list = expectRpcSuccess(await client.rpc("office_list_belehrung_transfer_resolutions", { p_applicant_id: applicantId, p_office_branch: BRANCH })) as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: "osh", training: "sicherheit", previous_status: "reconciliation_required", resolved_by: adminUserId });
    expectRpcError(await client.rpc("office_list_belehrung_transfer_resolutions", { p_applicant_id: applicantId, p_office_branch: OTHER_BRANCH }), "P0002");
  });

  test("the manual OSH list no longer offers a resolved record", async () => {
    const { applicantId } = await seed();
    const row = await reconRow(applicantId);
    const ids = async () => (expectRpcSuccess(await client.rpc("office_list_belehrung_osh_exports", { p_office_branch: BRANCH })) as Array<{ export_id: string }>).map((r) => r.export_id);
    expect(await ids()).toContain(row.id);
    await resolve({ exportId: row.id as string });
    expect(await ids()).not.toContain(row.id);
  });

  test("Lohn reads the same list and counter without the resolution permission", async () => {
    const { applicantId } = await seed();
    const row = await reconRow(applicantId);
    const lohnList = (expectRpcSuccess(await client.rpc("lohn_list_belehrungen", { p_lohn_user_id: lohnUserId, p_view: "osh_fehler", p_page: 1, p_page_size: 100 })) as ListPage[])[0];
    expect(lohnList.items.some((i) => i.export_id === row.id && i.kind === "osh")).toBe(true);
    const lohnCount = async () => Number((expectRpcSuccess(await client.rpc("lohn_get_belehrungen_summary", { p_lohn_user_id: lohnUserId })) as Array<Record<string, number | string>>)[0].count_osh_fehler);
    const before = await lohnCount();
    await resolve({ exportId: row.id as string });
    expect(await lohnCount()).toBe(before - 1);
    const after = (expectRpcSuccess(await client.rpc("lohn_list_belehrungen", { p_lohn_user_id: lohnUserId, p_view: "osh_fehler", p_page: 1, p_page_size: 100 })) as ListPage[])[0];
    expect(after.items.some((i) => i.export_id === row.id)).toBe(false);
  });

  describe("concurrency with the worker (row lock)", () => {
    const claimSql = `update public.belehrung_osh_exports e set status = 'in_flight', claim_token = gen_random_uuid(), claimed_at = now(), attempts = e.attempts + 1
                       where e.id = $1 and (e.status = 'pending' or (e.status = 'failed' and e.attempts < 5)) returning e.claim_token`;

    async function failedRow() {
      const { applicantId } = await seed();
      const row = await reconRow(applicantId);
      await pool.query(`update public.belehrung_osh_exports set status = 'failed', last_error_code = 'preread_http_500' where id = $1`, [row.id]);
      return { applicantId, id: row.id as string };
    }

    test("a worker claim started while the resolution holds the lock waits and then no longer matches", async () => {
      const { applicantId, id } = await failedRow();
      const a: PoolClient = await pool.connect();
      const b: PoolClient = await pool.connect();
      try {
        await a.query("begin");
        const r = await a.query(`select * from public.office_resolve_belehrung_transfer_error('osh', $1, 'manuell', $2, $3)`, [id, adminUserId, BRANCH]);
        expect(r.rows[0].outcome).toBe("resolved");
        const claim = b.query(claimSql, [id]); // blocks on the row lock held by the open transaction
        await new Promise((res) => setTimeout(res, 400));
        await a.query("commit");
        const claimed = await claim;
        expect(claimed.rowCount).toBe(0);
      } finally {
        a.release();
        b.release();
      }
      expect((await reconRow(applicantId)).status).toBe("manually_resolved");
    });

    test("a claim that committed first makes the record in-flight: the resolution is refused and the claim stands", async () => {
      const { applicantId, id } = await failedRow();
      const claimed = await pool.query(claimSql, [id]);
      expect(claimed.rowCount).toBe(1);
      const out = (expectRpcSuccess(await resolve({ exportId: id })) as Array<{ outcome: string }>)[0].outcome;
      expect(out).toBe("not_resolvable");
      expect((await reconRow(applicantId)).status).toBe("in_flight");
      // and a stale sweep afterwards moves it to reconciliation_required, never to manually_resolved or exported
      await pool.query(`update public.belehrung_osh_exports set claimed_at = now() - interval '2 hours' where id = $1`, [id]);
      await client.rpc("internal_belehrung_osh_sweep_stale", { p_stale_minutes: 30 });
      expect((await reconRow(applicantId)).status).toBe("reconciliation_required");
    });

    test("two simultaneous resolutions: exactly one wins, one audit row", async () => {
      const { id } = await failedRow();
      const results = await Promise.all([resolve({ exportId: id }), resolve({ exportId: id, reason: "zweiter Versuch" })]);
      const outcomes = results.map((r) => (expectRpcSuccess(r) as Array<{ outcome: string }>)[0].outcome).sort();
      expect(outcomes).toEqual(["not_resolvable", "resolved"]);
      expect((await pool.query(`select count(*)::int as n from public.belehrung_transfer_resolutions where osh_export_id = $1`, [id])).rows[0].n).toBe(1);
    });

    test("a stale in-flight sweep cannot overwrite a resolved record", async () => {
      const { applicantId, id } = await failedRow();
      await resolve({ exportId: id });
      await pool.query(`update public.belehrung_osh_exports set claimed_at = now() - interval '2 hours' where id = $1`, [id]);
      const swept = await client.rpc("internal_belehrung_osh_sweep_stale", { p_stale_minutes: 30 });
      expect(swept.error).toBeNull();
      expect((await reconRow(applicantId)).status).toBe("manually_resolved");
    });

    test("completion export: worker claim vs resolution", async () => {
      const { applicantId } = await seed();
      const exportId = await addCompletionExport(applicantId, "failed", { errorCode: "zvoove_read_failed" });
      const a: PoolClient = await pool.connect();
      const b: PoolClient = await pool.connect();
      try {
        await a.query("begin");
        await a.query(`select * from public.office_resolve_belehrung_transfer_error('completion', $1, 'manuell', $2, $3)`, [exportId, adminUserId, BRANCH]);
        const claim = b.query(`select * from public.internal_belehrung_cexp_claim($1, 'upload', 99)`, [exportId]);
        await new Promise((res) => setTimeout(res, 400));
        await a.query("commit");
        expect((await claim).rowCount).toBe(0);
      } finally {
        a.release();
        b.release();
      }
      expect((await pool.query(`select status from public.belehrung_completion_exports where id = $1`, [exportId])).rows[0].status).toBe("manually_resolved");
    });
  });
});
