import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { markLohnCompleted, openLohnArchiveRuleWindow, setLohnArchiveRuleEffectiveAt } from "../../helpers/lohn-fixtures";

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
  let originalEffectiveAt: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    originalEffectiveAt = await openLohnArchiveRuleWindow(dbPool);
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
    await setLohnArchiveRuleEffectiveAt(dbPool, originalEffectiveAt);
    await deleteTestOfficeUser(client, officeEmail);
    await dbPool.end();
  });

  // Export completed 2098-11-18T22:30Z -> eligible exactly 5 x 24h later.
  const EXPORT = "2098-11-18T22:30:00Z";
  const BEFORE_BOUNDARY = "2098-11-23T22:29:59Z";
  const AT_BOUNDARY = "2098-11-23T22:30:00Z";

  async function setEnabled(enabled: boolean) {
    await dbPool.query("update public.applicant_lifecycle_settings set value = $1 where key = 'auto_archive_enabled'", [enabled ? "true" : "false"]);
  }

  async function applicant(): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    applicantIds.push(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" }));
    // The inactivity clock starts at the last QUALIFYING activity (here: the submission). The fixtures submit at the
    // moment of their export, so the 5 days run from that instant. Exports themselves are not activity.
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = $2 where id = $1", [applicantId, EXPORT]);
    // Automatic archiving only selects applicants Lohn completed ("Erledigt"). The completion is long ago, so the
    // qualifying-activity clock (the submission above) stays the one the tests measure; requirements are waived
    // before it, because outstanding documents now block archiving.
    await markLohnCompleted(dbPool, applicantId);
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

  // Exports in these fixtures carry historical dates. Data that is "newer than the export" would
  // (correctly) make the export not current, so fixtures that simulate an old export also date the
  // applicant's data before it. Triggers are bypassed for this session only (fixture backdating).
  async function backdateData(id: string, at: string) {
    const c = await dbPool.connect();
    try {
      await c.query("set session_replication_role = replica");
      await c.query("update public.applicant_profiles set updated_at = $2 where applicant_id = $1", [id, at]);
    } finally {
      await c.query("reset session_replication_role").catch(() => undefined);
      c.release();
    }
  }

  const isArchived = async (id: string) =>
    ((await dbPool.query("select 1 from public.applicant_archives where applicant_id = $1", [id])).rowCount ?? 0) > 0;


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

  test("a later export (already_current) does not restart the clock: exports are not applicant activity", async () => {
    await setEnabled(true);
    const id = await applicant();
    await attempt(id, "success", EXPORT);
    await attempt(id, "already_current", "2098-11-23T10:00:00Z"); // a re-export five days after submission
    await run(BEFORE_BOUNDARY);
    expect(await isArchived(id)).toBe(false);
    await run(AT_BOUNDARY);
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
    // the Lohn archive rule already excludes an applicant with an in-flight export at selection (it is not even evaluated)
    expect(result.evaluated).toBe(0);
    expect(result.archived).toBe(0);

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
    expect(blocked.evaluated).toBe(0); // excluded at selection by the Lohn archive rule, not counted as skipped_in_flight
    expect(blocked.archived).toBe(0);

    // a later success resolves the uncertainty; the clock is NOT restarted by it (exports are not activity)
    await attempt(id, "success", "2098-11-24T10:00:00Z");
    await run("2098-11-24T10:00:00Z");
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

    // Once the attempt is committed it is an in-flight export: excluded at selection (the archive step would refuse too).
    const after = await run(AT_BOUNDARY);
    expect(after.archived).toBe(0);
    expect(after.evaluated).toBe(0);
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

  // ---------------------------------------------------------------------------------------------
  // Export currency: a successful export only licenses automatic archiving while it provably still
  // represents the applicant's data. Real clock here (no fixed 2098 dates): "changed after the export"
  // means a real later write, so the actual updated_at / attempt predicates are exercised.
  // ---------------------------------------------------------------------------------------------
  describe("export currency (a failed or missing newer export of changed data blocks automatic archiving)", () => {
    const DAYS = 24 * 3600 * 1000;
    const plus = (days: number) => new Date(Date.now() + days * DAYS).toISOString();

    async function exportNow(id: string, status: string, scope = "full", resolved = status !== "pending") {
      await dbPool.query(
        `insert into public.applicant_zvoove_export_attempts
           (applicant_id, personalnummer, status, scope, resolved_resource_type, resolved_zvoove_resource_id, resolved_at, created_at)
         values ($1, 'p-1', $2, $3, 'candidate', 'z-1', case when $4::boolean then clock_timestamp() end, clock_timestamp())`,
        [id, status, scope, resolved],
      );
    }
    // Real-clock tests: the applicant submitted `daysAgo` days ago (the qualifying activity that starts the clock).
    const submittedAgo = (id: string, daysAgo: number) =>
      dbPool.query("update public.applicants set submitted_at = now() - ($2::numeric * interval '1 day') where id = $1", [id, daysAgo]);
    const changeData = (id: string) =>
      dbPool.query("update public.applicant_profiles set first_name = first_name || 'x' where applicant_id = $1", [id]);
    const currency = async (id: string) =>
      (await dbPool.query("select public.internal_applicant_export_currency($1) as c", [id])).rows[0].c as string;
    const dueNow = async (id: string, days = 6) =>
      ((await dbPool.query("select 1 from public.internal_applicants_due_for_auto_archive($1, 5, array[$2]::uuid[])", [plus(days), id])).rowCount ?? 0) > 0;
    const autoRpc = async (id: string) =>
      (await dbPool.query("select public.internal_archive_applicant($1, 'auto_export', null, null) as r", [id])).rows[0].r as string;

    test("success followed by a redundant failed retry, data unchanged: still allowed", async () => {
      await setEnabled(true);
      const id = await applicant();
      await submittedAgo(id, 0);
      await exportNow(id, "success");
      await exportNow(id, "failed");
      expect(await currency(id)).toBe("current");
      expect(await dueNow(id)).toBe(true);
      expect((await run(plus(6))).archived).toBe(1);
      expect(await isArchived(id)).toBe(true);
    });

    test("success, then changed applicant data, then a failed export: blocked at selection and at the archive RPC", async () => {
      await setEnabled(true);
      const id = await applicant();
      await exportNow(id, "success");
      await changeData(id);
      await exportNow(id, "failed");
      expect(await currency(id)).toBe("stale");
      expect(await dueNow(id)).toBe(false);
      const result = await run(plus(6));
      expect(result.archived).toBe(0);
      expect(await isArchived(id)).toBe(false);
      expect(await autoRpc(id)).toBe("export_not_current");
      expect(await isArchived(id)).toBe(false);
    });

    test("changed data with no newer export attempt at all cannot be proven covered: blocked", async () => {
      const id = await applicant();
      await exportNow(id, "success");
      await changeData(id);
      expect(await currency(id)).toBe("stale");
      expect(await dueNow(id)).toBe(false);
      expect(await autoRpc(id)).toBe("export_not_current");
    });

    test("success, then changed data, then a pending updated export: blocked as in flight", async () => {
      const id = await applicant();
      await exportNow(id, "success");
      await changeData(id);
      await exportNow(id, "pending");
      expect(await autoRpc(id)).toBe("export_in_flight");
      expect(await isArchived(id)).toBe(false);
    });

    test("success, then changed data, then an unresolved partial export: blocked at selection and at the archive RPC", async () => {
      const id = await applicant();
      await exportNow(id, "success");
      await changeData(id);
      await exportNow(id, "partial_success");
      expect(await dueNow(id)).toBe(false);
      expect(await currency(id)).toBe("unprovable");
      expect(await autoRpc(id)).toBe("export_in_flight");
    });

    test("a newer export that succeeds does not restart the clock; it only has to be current and resolved", async () => {
      await setEnabled(true);
      const id = await applicant();
      await submittedAgo(id, 31);
      await backdateData(id, plus(-31));
      await attempt(id, "success", plus(-30)); // old, long overdue on its own
      await changeData(id); // data changed after it
      await exportNow(id, "partial_success"); // newer export, unresolved
      expect((await run(plus(0.1))).archived).toBe(0);

      await exportNow(id, "success"); // newer export completes and is verified (resolved)
      expect(await currency(id)).toBe("current");
      expect(await dueNow(id, 0.1)).toBe(true); // 31 quiet days: the export is no activity
      expect((await run(plus(0.1))).archived).toBe(1);
    });

    test("manual reconciliation counts as Office activity, so resolving an old partial export restarts the clock", async () => {
      const id = await applicant();
      await backdateData(id, plus(-31));
      await attempt(id, "success", plus(-30));
      await exportNow(id, "partial_success");
      const doc = await dbPool.query(
        `insert into public.applicant_documents (applicant_id, document_type, original_filename, mime_type, file_size, storage_path, status, uploaded_at, verified_at)
         values ($1, 'infection_protection_instruction', 'a.png', 'image/png', 10, $2, 'verified', now() - interval '40 days', now() - interval '40 days') returning id`,
        [id, `${id}/reconcile/a.png`],
      );
      const attemptId = (await dbPool.query("select id from public.applicant_zvoove_export_attempts where applicant_id = $1 and status = 'partial_success'", [id])).rows[0].id;
      const before = (await dbPool.query("select public.internal_office_last_activity($1) as t", [id])).rows[0].t as Date | null;
      await dbPool.query(
        `insert into public.applicant_zvoove_document_exports
           (export_attempt_id, applicant_document_id, sha256_checksum, resolved_resource_type, resolved_resource_id, document_route, status, reconciliation_resolved_at, reconciliation_note)
         values ($1, $2, repeat('a', 64), 'candidate', '1', 'GB', 'failed', now(), 'manual')`,
        [attemptId, doc.rows[0].id],
      );
      const after = (await dbPool.query("select public.internal_office_last_activity($1) as t", [id])).rows[0].t as Date;
      try {
        expect(after.getTime()).toBeGreaterThan((before ?? new Date(0)).getTime());
        expect(Math.abs(after.getTime() - Date.now())).toBeLessThan(60_000);
      } finally {
        // document exports restrict deleting their attempts; remove the fixture rows so cleanup works
        await dbPool.query("delete from public.applicant_zvoove_document_exports where export_attempt_id = $1", [attemptId]);
      }
    });

    test("unknown evidence fails closed: no profile row, or only a documents-only success", async () => {
      const noProfile = await applicant();
      await exportNow(noProfile, "success");
      await dbPool.query("delete from public.applicant_profiles where applicant_id = $1", [noProfile]);
      expect(await currency(noProfile)).toBe("unprovable");
      expect(await dueNow(noProfile)).toBe(false);
      expect(await autoRpc(noProfile)).toBe("export_not_current");

      const onlyDocuments = await applicant();
      await exportNow(onlyDocuments, "success", "documents_only");
      expect(await currency(onlyDocuments)).toBe("unprovable");
      expect(await dueNow(onlyDocuments)).toBe(false);
      expect(await autoRpc(onlyDocuments)).toBe("export_not_current");
    });

    test("a document uploaded or verified after the export is not covered until a newer export completes", async () => {
      const id = await applicant();
      await exportNow(id, "success");
      expect(await currency(id)).toBe("current");
      await dbPool.query(
        `insert into public.applicant_documents (applicant_id, document_type, original_filename, mime_type, file_size, storage_path, status, uploaded_at)
         values ($1, 'infection_protection_instruction', 'b.png', 'image/png', 10, $2, 'uploaded', now())`,
        [id, `${id}/late/b.png`],
      );
      expect(await currency(id)).toBe("stale");
      await exportNow(id, "success", "documents_only");
      expect(await currency(id)).toBe("current");
    });

    test("an export completing concurrently with the archive run: the run skips, then the new export decides", async () => {
      await setEnabled(true);
      const id = await applicant();
      await submittedAgo(id, 31);
      await backdateData(id, plus(-31));
      await attempt(id, "success", plus(-30));
      await changeData(id); // stale: the old export does not cover this change

      const exporter = await dbPool.connect();
      try {
        await exporter.query("begin");
        await exporter.query(
          "insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, scope, resolved_resource_type, resolved_zvoove_resource_id, resolved_at, created_at) values ($1, 'p-1', 'success', 'full', 'candidate', 'z-1', now(), now())",
          [id],
        );
        const during = await run(plus(6), 100, [id]);
        expect(during.archived).toBe(0);
        // the stale applicant is not even selected while the new export is uncommitted
        expect(during.evaluated).toBe(0);
        await exporter.query("commit");
      } catch (error) {
        await exporter.query("rollback").catch(() => undefined);
        throw error;
      } finally {
        exporter.release();
      }
      expect((await run(plus(4), 100, [id])).archived).toBe(1); // the new export is current; 31 quiet days
    });

    test("the direct archive RPC enforces the rule for the automatic source only; a manual archive stays an explicit Office decision", async () => {
      const stale = await applicant();
      await exportNow(stale, "success");
      await changeData(stale);
      expect(await autoRpc(stale)).toBe("export_not_current");
      expect(await isArchived(stale)).toBe(false);
      // a manual archive of an exported applicant is Lohn's (the Office RPC refuses it): same internal step, manual source
      const manual = (await dbPool.query("select public.internal_archive_applicant($1, 'manual', null, 'Test') as outcome", [stale])).rows as { outcome: string }[];
      expect(manual[0].outcome).toBe("archived");

      const current = await applicant();
      await exportNow(current, "success");
      expect(await autoRpc(current)).toBe("archived");
    });
  });

  test("a restored applicant is not archived again until 5 full days after the restore, then starts a new period", async () => {
    await setEnabled(true);
    const id = await applicant();
    await backdateData(id, "1999-12-31T10:00:00Z");
    await dbPool.query("update public.applicants set submitted_at = '1999-12-31T10:00:00Z' where id = $1", [id]);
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
    const first = await run("2099-06-01T10:00:00Z", 2);
    expect(first.evaluated).toBeLessThanOrEqual(2);
    expect(first.archived).toBeLessThanOrEqual(2);
    for (let n = 0; n < 6; n += 1) await run("2099-06-01T10:00:00Z", 2);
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
