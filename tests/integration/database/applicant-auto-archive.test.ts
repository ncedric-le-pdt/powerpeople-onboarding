import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type RunRow = { run_id: string; mode: string; evaluated: number; archived: number; skipped_in_flight: number; skipped_other: number; failed: number };

// Package 1: automatic archive after 5 FULL days (5 x 24h) without meaningful
// Office activity, counted from the later of the latest successful direct zvoove
// export and the last Office activity. Times are fixed in 2098 so the
// synthetic applicants are due independently of the wall clock.
describe.skipIf(!hasIsolatedTestEnvironment)("applicant auto-archive job", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const officeEmail = generateSyntheticOfficeEmail();
  let officeUserId: string;
  const applicantIds: string[] = [];

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
  });

  afterEach(async () => {
    await setEnabled(false);
    if (applicantIds.length > 0) {
      await dbPool.query("delete from public.applicants where id = any($1::uuid[])", [applicantIds]);
      applicantIds.length = 0;
    }
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await dbPool.end();
  });

  async function setEnabled(enabled: boolean) {
    await dbPool.query("update public.applicant_lifecycle_settings set value = $1 where key = 'auto_archive_enabled'", [enabled ? "true" : "false"]);
  }

  async function applicant(): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    applicantIds.push(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" }));
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() where id = $1", [applicantId]);
    return applicantId;
  }

  async function attempt(applicantId: string, status: string, resolvedAt: string | null) {
    await dbPool.query(
      "insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, resolved_at, created_at) values ($1, 'p-1', $2, $3, coalesce($3::timestamptz, now()))",
      [applicantId, status, resolvedAt],
    );
  }

  // Every run is restricted to this file's own applicants (or the given ones):
  // the job is global by design, and with a far-future clock it would otherwise
  // act on other test files' applicants when files run in parallel.
  async function run(now: string, batch = 100, only: string[] = applicantIds): Promise<RunRow> {
    return (
      expectRpcSuccess(
        await client.rpc("internal_run_applicant_auto_archive", { p_batch_size: batch, p_now: now, p_applicant_ids: only }),
      ) as RunRow[]
    )[0];
  }

  const isArchived = async (id: string) =>
    ((await dbPool.query("select 1 from public.applicant_archives where applicant_id = $1", [id])).rowCount ?? 0) > 0;

  // Export completed 2098-11-18T22:30Z -> eligible exactly 5 x 24h later.
  const EXPORT = "2098-11-18T22:30:00Z";
  const BEFORE_BOUNDARY = "2098-11-23T22:29:59Z";
  const AT_BOUNDARY = "2098-11-23T22:30:00Z";

  test("is disabled by default: it only evaluates, archives nothing and records the run", async () => {
    const setting = await dbPool.query("select value from public.applicant_lifecycle_settings where key = 'auto_archive_enabled'");
    expect(setting.rows[0].value).toBe("false");
    const id = await applicant();
    await attempt(id, "success", EXPORT);

    const result = await run(AT_BOUNDARY);
    expect(result.mode).toBe("evaluate");
    expect(result.evaluated).toBeGreaterThanOrEqual(1);
    expect(result.archived).toBe(0);
    expect(await isArchived(id)).toBe(false);
    const logged = await dbPool.query("select mode, archived from public.applicant_lifecycle_job_runs where id = $1", [result.run_id]);
    expect(logged.rows[0]).toEqual({ mode: "evaluate", archived: 0 });
  });

  test("archives exactly after 5 full days and not a second earlier", async () => {
    await setEnabled(true);
    const id = await applicant();
    await attempt(id, "success", EXPORT);

    await run("2098-11-22T12:00:00Z");
    expect(await isArchived(id)).toBe(false);
    await run(BEFORE_BOUNDARY);
    expect(await isArchived(id)).toBe(false);

    const result = await run(AT_BOUNDARY);
    expect(result.mode).toBe("archive");
    expect(await isArchived(id)).toBe(true);
    const archive = await dbPool.query("select source, archived_by from public.applicant_archives where applicant_id = $1", [id]);
    expect(archive.rows[0]).toEqual({ source: "auto_export", archived_by: null });
    const events = await dbPool.query("select event_type, source, actor from public.applicant_archive_events where applicant_id = $1", [id]);
    expect(events.rows).toEqual([{ event_type: "archived", source: "auto_export", actor: null }]);
  });

  test("is idempotent: a rerun does nothing to an archived applicant and keeps its archive period", async () => {
    await setEnabled(true);
    const id = await applicant();
    await attempt(id, "success", EXPORT);
    await run(AT_BOUNDARY);
    const first = (await dbPool.query("select archived_at from public.applicant_archives where applicant_id = $1", [id])).rows[0].archived_at as Date;
    const again = await run("2098-12-30T10:00:00Z");
    expect(again.failed).toBe(0);
    const second = (await dbPool.query("select archived_at from public.applicant_archives where applicant_id = $1", [id])).rows[0].archived_at as Date;
    expect(second.getTime()).toBe(first.getTime());
    expect((await dbPool.query("select 1 from public.applicant_archive_events where applicant_id = $1", [id])).rowCount).toBe(1);
  });

  test("uses the LATEST successful export: a later already_current moves the due date", async () => {
    await setEnabled(true);
    const id = await applicant();
    await attempt(id, "success", EXPORT);
    await attempt(id, "already_current", "2098-11-23T10:00:00Z"); // due 2098-11-28T10:00Z
    await run("2098-11-28T09:00:00Z");
    expect(await isArchived(id)).toBe(false);
    await run("2098-11-28T11:00:00Z");
    expect(await isArchived(id)).toBe(true);
  });

  test("failed, pending and uncertain attempts alone never make an applicant due", async () => {
    await setEnabled(true);
    const id = await applicant();
    await attempt(id, "failed", EXPORT);
    await attempt(id, "pending", null);
    await attempt(id, "verification_failed", EXPORT);
    await run("2099-06-01T10:00:00Z");
    expect(await isArchived(id)).toBe(false);
  });

  test("an export that is pending or uncertain after an old success blocks archiving until resolved", async () => {
    await setEnabled(true);
    const id = await applicant();
    await attempt(id, "success", EXPORT);
    await attempt(id, "pending", null);
    const result = await run(AT_BOUNDARY);
    expect(await isArchived(id)).toBe(false);
    expect(result.skipped_in_flight).toBeGreaterThanOrEqual(1);

    await dbPool.query("update public.applicant_zvoove_export_attempts set status = 'failed', resolved_at = now() where applicant_id = $1 and status = 'pending'", [id]);
    await run(AT_BOUNDARY);
    expect(await isArchived(id)).toBe(true);
  });

  test("a verification_failed export after an old success blocks the job until a later success resolves it", async () => {
    await setEnabled(true);
    const id = await applicant();
    await attempt(id, "success", EXPORT);
    await attempt(id, "verification_failed", "2098-11-19T08:00:00Z");
    const blocked = await run(AT_BOUNDARY);
    expect(await isArchived(id)).toBe(false);
    expect(blocked.skipped_in_flight).toBe(1);
    expect(blocked.archived).toBe(0);

    // a later success resolves the uncertainty; the clock restarts from that export
    await attempt(id, "success", "2098-11-24T10:00:00Z");
    await run("2098-11-29T09:59:59Z");
    expect(await isArchived(id)).toBe(false);
    await run("2098-11-29T10:00:00Z");
    expect(await isArchived(id)).toBe(true);
  });

  test("a success without a resolved_at is not a completed export: it never makes an applicant due", async () => {
    await setEnabled(true);
    const id = await applicant();
    await attempt(id, "success", null);
    const result = await run("2099-06-01T10:00:00Z");
    expect(result.evaluated).toBe(0);
    expect(await isArchived(id)).toBe(false);
  });

  test("an export attempt that is being created concurrently cannot be overtaken by the archive job", async () => {
    await setEnabled(true);
    const id = await applicant();
    await attempt(id, "success", EXPORT);

    // The exporter's uncommitted 'pending' insert holds a key-share lock on the applicant row
    // (the foreign key), so the job's FOR UPDATE SKIP LOCKED skips the applicant instead of archiving it.
    const exporter = await dbPool.connect();
    try {
      await exporter.query("begin");
      await exporter.query(
        "insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, created_at) values ($1, 'p-1', 'pending', now())",
        [id],
      );
      const during = await run(AT_BOUNDARY);
      expect(during.archived).toBe(0);
      expect(during.skipped_other).toBe(1);
      expect(await isArchived(id)).toBe(false);
      await exporter.query("commit");
    } catch (error) {
      await exporter.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      exporter.release();
    }

    // Once the attempt is committed it is an in-flight export and the authoritative archive step refuses.
    const after = await run(AT_BOUNDARY);
    expect(after.archived).toBe(0);
    expect(after.skipped_in_flight).toBe(1);
    expect(await isArchived(id)).toBe(false);
  });

  test("while the archive decision is in progress an exporter cannot slip a new attempt in between check and insert", async () => {
    const id = await applicant();
    await attempt(id, "success", EXPORT);
    const archiver = await dbPool.connect();
    const exporter = await dbPool.connect();
    try {
      await archiver.query("begin");
      const archived = await archiver.query("select public.internal_archive_applicant($1, 'auto_export', null, null) as r", [id]);
      expect(archived.rows[0].r).toBe("archived");

      // The attempt insert needs a key-share lock on the applicant row that the archiver holds FOR UPDATE.
      // The short lock_timeout is the probe: a blocked insert proves the two decisions are serialized.
      await exporter.query("begin");
      await exporter.query("set local lock_timeout = '300ms'");
      await expect(
        exporter.query(
          "insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, created_at) values ($1, 'p-1', 'pending', now())",
          [id],
        ),
      ).rejects.toMatchObject({ code: "55P03" });
      await exporter.query("rollback");
    } finally {
      await archiver.query("rollback").catch(() => undefined);
      archiver.release();
      exporter.release();
    }
    expect(await isArchived(id)).toBe(false);
  });

  test("a restored applicant is not archived again until 5 full days after the restore, then starts a new period", async () => {
    await setEnabled(true);
    const id = await applicant();
    await attempt(id, "success", "2000-01-01T10:00:00Z"); // long overdue
    await run("2000-02-01T10:00:00Z");
    expect(await isArchived(id)).toBe(true);
    const first = (await dbPool.query("select archived_at from public.applicant_archives where applicant_id = $1", [id])).rows[0].archived_at as Date;

    expectRpcSuccess(await client.rpc("office_restore_applicant", { p_applicant_id: id, p_office_user_id: officeUserId, p_office_branch: "Mannheim" }));
    expect(await isArchived(id)).toBe(false);
    const restoredAt = (
      await dbPool.query("select max(created_at) as t from public.applicant_archive_events where applicant_id = $1 and event_type = 'restored'", [id])
    ).rows[0].t as Date;

    await run(new Date(restoredAt.getTime() + 4 * 24 * 3600 * 1000).toISOString()); // still inside the grace period
    expect(await isArchived(id)).toBe(false);
    await run(new Date(restoredAt.getTime() + 6 * 24 * 3600 * 1000).toISOString());
    expect(await isArchived(id)).toBe(true);

    const second = (await dbPool.query("select archived_at from public.applicant_archives where applicant_id = $1", [id])).rows[0].archived_at as Date;
    expect(second.getTime()).toBeGreaterThan(first.getTime());
    const periods = await dbPool.query("select count(distinct period_archived_at)::int as n from public.applicant_archive_events where applicant_id = $1", [id]);
    expect(periods.rows[0].n).toBe(2);
    const events = await dbPool.query("select event_type from public.applicant_archive_events where applicant_id = $1 order by created_at", [id]);
    expect(events.rows.map((e) => e.event_type)).toEqual(["archived", "restored", "archived"]);
  });

  test("work is bounded per run: a batch of 2 archives at most 2 and the next run continues", async () => {
    await setEnabled(true);
    const ids = [await applicant(), await applicant(), await applicant()];
    for (const id of ids) await attempt(id, "success", "2097-01-01T10:00:00Z");
    const first = await run("2097-06-01T10:00:00Z", 2);
    expect(first.evaluated).toBeLessThanOrEqual(2);
    expect(first.archived).toBeLessThanOrEqual(2);
    for (let n = 0; n < 6; n += 1) await run("2097-06-01T10:00:00Z", 2);
    for (const id of ids) expect(await isArchived(id)).toBe(true);
  });

  test("overlapping runs are serialized: a run that cannot take the job lock does nothing", async () => {
    await setEnabled(true);
    const id = await applicant();
    await attempt(id, "success", EXPORT);
    const holder = await dbPool.connect();
    try {
      await holder.query("select pg_advisory_lock(hashtext('applicant_auto_archive'))");
      const locked = await run(AT_BOUNDARY);
      expect(locked.mode).toBe("locked");
      expect(locked.archived).toBe(0);
      expect(await isArchived(id)).toBe(false);
    } finally {
      await holder.query("select pg_advisory_unlock_all()");
      holder.release();
    }
    await run(AT_BOUNDARY);
    expect(await isArchived(id)).toBe(true);
  });

  test("archiving changes no export, document or status data", async () => {
    await setEnabled(true);
    const id = await applicant();
    await attempt(id, "success", EXPORT);
    const snap = async () =>
      (
        await dbPool.query(
          `select (select to_jsonb(a) from public.applicants a where a.id = $1) as applicant,
                  (select coalesce(jsonb_agg(to_jsonb(x) order by x.id), '[]') from public.applicant_zvoove_export_attempts x where x.applicant_id = $1) as attempts`,
          [id],
        )
      ).rows[0];
    const before = await snap();
    await run(AT_BOUNDARY);
    expect(await isArchived(id)).toBe(true);
    expect(await snap()).toEqual(before);
  });

  test("validation and privileges: bad batch size is refused; only service_role can run it; settings are not writable by API roles", async () => {
    expectRpcError(await client.rpc("internal_run_applicant_auto_archive", { p_batch_size: 0 }), "P0004");
    expectRpcError(await client.rpc("internal_run_applicant_auto_archive", { p_batch_size: 501 }), "P0004");
    const { rows } = await dbPool.query(
      `select has_function_privilege('service_role', 'public.internal_run_applicant_auto_archive(integer,timestamptz,uuid[])', 'execute') as a,
              has_function_privilege('authenticated', 'public.internal_run_applicant_auto_archive(integer,timestamptz,uuid[])', 'execute') as b,
              has_function_privilege('anon', 'public.internal_run_applicant_auto_archive(integer,timestamptz,uuid[])', 'execute') as c,
              has_table_privilege('service_role', 'public.applicant_lifecycle_settings', 'update') as d,
              has_table_privilege('authenticated', 'public.applicant_lifecycle_settings', 'update') as e,
              has_function_privilege('service_role', 'public.internal_applicants_due_for_auto_archive(timestamptz,integer,uuid[])', 'execute') as f`,
    );
    expect(rows[0]).toEqual({ a: true, b: false, c: false, d: false, e: false, f: false });
    void randomUUID;
  });
});
