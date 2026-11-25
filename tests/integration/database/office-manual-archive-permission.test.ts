import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

// Manual archiving by export state (20261128120000_manual_archive_permission_by_export_state.sql):
// Office archives applicants NOT exported to Lohn (own branch); exported ones only Lohn (own branch).

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)("manual archive permission by export state", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  const officeMannheimEmail = generateSyntheticOfficeEmail();
  const officeHannoverEmail = generateSyntheticOfficeEmail();
  const lohnMannheimEmail = generateSyntheticLohnEmail();
  const lohnHannoverEmail = generateSyntheticLohnEmail();
  let officeMannheim: string;
  let officeHannover: string;
  let lohnMannheim: string;
  let lohnHannover: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeMannheim = (await ensureTestOfficeUser(client, { email: officeMannheimEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    officeHannover = (await ensureTestOfficeUser(client, { email: officeHannoverEmail, password: "Test-Password-1!", branch: "Hannover" })).userId;
    lohnMannheim = (await ensureTestLohnUser(client, { email: lohnMannheimEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    lohnHannover = (await ensureTestLohnUser(client, { email: lohnHannoverEmail, password: "Test-Password-1!", branch: "Hannover" })).userId;
  });

  afterEach(async () => {
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeMannheimEmail);
    await deleteTestOfficeUser(client, officeHannoverEmail);
    await deleteTestLohnUser(client, lohnMannheimEmail);
    await deleteTestLohnUser(client, lohnHannoverEmail);
    await dbPool.end();
  });

  async function applicant(): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" }));
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() - interval '1 hour' where id = $1", [applicantId]);
    expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
    return applicantId;
  }

  const markWorkflowExported = (id: string) =>
    dbPool.query(
      `insert into public.applicant_office_workflow (applicant_id, status) values ($1, 'exported')
       on conflict (applicant_id) do update set status = 'exported'`,
      [id],
    );
  const addAttempt = (id: string, status: string) =>
    dbPool.query(
      "insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, resolved_at) values ($1, 'p-1', $2, case when $2 in ('pending', 'in_flight') then null else now() end)",
      [id, status],
    );

  const officeArchive = (userId: string, id: string, branch = "Mannheim", reason = "Nicht angetreten") =>
    client.rpc("office_archive_applicant", { p_applicant_id: id, p_office_user_id: userId, p_office_branch: branch, p_reason: reason });
  const lohnArchive = (userId: string | null, id: string, reason = "Test") =>
    client.rpc("lohn_archive_applicant", { p_lohn_user_id: userId, p_applicant_id: id, p_reason: reason });
  const outcome = (result: { data: unknown; error: unknown }) => (expectRpcSuccess(result as never) as { outcome: string }[])[0].outcome;
  const archived = async (id: string) => (await dbPool.query("select source, archived_by, reason from public.applicant_archives where applicant_id = $1", [id])).rows[0];

  describe("Office: applicants not exported to Lohn", () => {
    test("archives with confirmation data, records actor + reason, and deletes or rejects nothing", async () => {
      const id = await applicant();
      const before = (await dbPool.query("select status from public.applicants where id = $1", [id])).rows[0].status;
      const requirements = (await dbPool.query("select count(*)::int as n from public.applicant_document_requirements where applicant_id = $1", [id])).rows[0].n;

      expect(outcome(await officeArchive(officeMannheim, id, "Mannheim", "  Hat sich nicht gemeldet  "))).toBe("archived");

      expect(await archived(id)).toEqual({ source: "manual", archived_by: officeMannheim, reason: "Hat sich nicht gemeldet" });
      const events = await dbPool.query("select event_type, actor, reason from public.applicant_archive_events where applicant_id = $1", [id]);
      expect(events.rows).toEqual([{ event_type: "archived", actor: officeMannheim, reason: "Hat sich nicht gemeldet" }]);
      // no deletion, rejection or withdrawal: the record, its status and its requirements are untouched
      expect((await dbPool.query("select status from public.applicants where id = $1", [id])).rows[0].status).toBe(before);
      expect((await dbPool.query("select count(*)::int as n from public.applicant_document_requirements where applicant_id = $1", [id])).rows[0].n).toBe(requirements);
      expect((await dbPool.query("select 1 from public.applicant_operational_outcomes where applicant_id = $1", [id])).rowCount).toBe(0);
    });

    test("is idempotent; a reason is mandatory (max 500)", async () => {
      const id = await applicant();
      expectRpcError(await officeArchive(officeMannheim, id, "Mannheim", "  "), "P0004");
      expectRpcError(await officeArchive(officeMannheim, id, "Mannheim", "x".repeat(501)), "P0004");
      expect(await archived(id)).toBeUndefined();
      expect(outcome(await officeArchive(officeMannheim, id))).toBe("archived");
      expect(outcome(await officeArchive(officeMannheim, id))).toBe("already_archived");
    });

    test("cross-branch and identity checks: another branch, an unknown id and a Lohn id archive nothing", async () => {
      const id = await applicant();
      expectRpcError(await officeArchive(officeHannover, id, "Hannover"), "P0002"); // own user, applicant of another branch
      expectRpcError(await officeArchive(officeHannover, id, "Mannheim"), "P0002"); // claiming the other branch
      expectRpcError(await officeArchive(randomUUID(), id), "P0002");
      expectRpcError(await officeArchive(lohnMannheim, id), "P0002"); // a Lohn id is no Office identity
      expect(await archived(id)).toBeUndefined();
    });
  });

  describe("Office: applicants exported to Lohn are refused", () => {
    test.each([
      ["workflow status exported", (id: string) => markWorkflowExported(id)],
      ["a successful full export", (id: string) => addAttempt(id, "success")],
      ["a current (already_current) export", (id: string) => addAttempt(id, "already_current")],
      ["a partial_success export", (id: string) => addAttempt(id, "partial_success")],
    ])("%s: Office gets 'exported_to_lohn' and nothing is archived", async (_name, setup) => {
      const id = await applicant();
      await setup(id);
      expect(outcome(await officeArchive(officeMannheim, id))).toBe("exported_to_lohn");
      expect(await archived(id)).toBeUndefined();
      expect((await dbPool.query("select 1 from public.applicant_archive_events where applicant_id = $1", [id])).rowCount).toBe(0);
    });

    test("an export that is pending or in flight is still refused as in flight", async () => {
      const id = await applicant();
      await addAttempt(id, "pending");
      expect(outcome(await officeArchive(officeMannheim, id))).toBe("export_in_flight");
      expect(await archived(id)).toBeUndefined();
    });

    test("the same applicant is archivable by Lohn of the same branch, not by another branch's Lohn", async () => {
      const id = await applicant();
      await markWorkflowExported(id);
      expectRpcError(await lohnArchive(lohnHannover, id), "P0002");
      expect(outcome(await lohnArchive(lohnMannheim, id, "Abgeschlossen"))).toBe("archived");
      expect(await archived(id)).toEqual({ source: "manual", archived_by: lohnMannheim, reason: "Abgeschlossen" });
    });
  });

  describe("Lohn: only exported applicants", () => {
    test("a not exported applicant is 'not found' for Lohn and Office can archive it", async () => {
      const id = await applicant();
      expectRpcError(await lohnArchive(lohnMannheim, id), "P0002");
      expect(await archived(id)).toBeUndefined();
      expect(outcome(await officeArchive(officeMannheim, id))).toBe("archived");
    });

    test("non-Lohn callers are refused outright (42501)", async () => {
      const id = await applicant();
      await markWorkflowExported(id);
      for (const caller of [officeMannheim, randomUUID(), null]) expectRpcError(await lohnArchive(caller, id), "42501");
    });
  });

  describe("concurrent changes of the export status", () => {
    async function inTransaction<T>(fn: (tx: import("pg").PoolClient) => Promise<T>, finish: "commit" | "rollback" = "commit") {
      const tx = await dbPool.connect();
      try {
        await tx.query("begin");
        const value = await fn(tx);
        return { tx, value, finish: async () => { await tx.query(finish); tx.release(); } };
      } catch (error) {
        await tx.query("rollback").catch(() => undefined);
        tx.release();
        throw error;
      }
    }

    function archiveViaPool(id: string, userId: string) {
      let settled = false;
      const promise = dbPool
        .query("select * from public.office_archive_applicant($1, $2, 'Mannheim', 'Gleichzeitig')", [id, userId])
        .then((r) => {
          settled = true;
          return r.rows[0].outcome as string;
        });
      return { promise, isSettled: () => settled };
    }

    test("an export attempt that starts first (uncommitted) makes the archive wait and then refuses it as in flight", async () => {
      const id = await applicant();
      const exporter = await inTransaction(async (tx) => {
        await tx.query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status) values ($1, 'p-2', 'pending')", [id]);
      });
      const attempt = archiveViaPool(id, officeMannheim);
      await new Promise((r) => setTimeout(r, 500));
      expect(attempt.isSettled()).toBe(false); // serialized behind the exporter's lock on the applicant
      await exporter.finish();
      expect(await attempt.promise).toBe("export_in_flight");
      expect(await archived(id)).toBeUndefined();
    });

    test("an export that completes first (uncommitted success + workflow exported) makes Office wait and then refuses it", async () => {
      const id = await applicant();
      const exporter = await inTransaction(async (tx) => {
        await tx.query("select 1 from public.applicants where id = $1 for update", [id]); // the export's write path locks the applicant
        await tx.query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, resolved_at) values ($1, 'p-3', 'success', now())", [id]);
        await tx.query("insert into public.applicant_office_workflow (applicant_id, status) values ($1, 'exported') on conflict (applicant_id) do update set status = 'exported'", [id]);
      });
      const attempt = archiveViaPool(id, officeMannheim);
      await new Promise((r) => setTimeout(r, 500));
      expect(attempt.isSettled()).toBe(false);
      await exporter.finish();
      expect(await attempt.promise).toBe("exported_to_lohn");
      expect(await archived(id)).toBeUndefined();
    });

    test("an Office archive in progress makes a concurrent export attempt wait and then fail (archived applicants cannot be exported)", async () => {
      const id = await applicant();
      const archiver = await inTransaction(async (tx) => {
        const r = await tx.query("select * from public.office_archive_applicant($1, $2, 'Mannheim', 'Gleichzeitig')", [id, officeMannheim]);
        expect(r.rows[0].outcome).toBe("archived");
      });
      let rejected: string | null = null;
      let settled = false;
      const exportAttempt = dbPool
        .query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status) values ($1, 'p-4', 'pending')", [id])
        .catch((e: { code?: string }) => {
          rejected = e.code ?? "?";
        })
        .finally(() => {
          settled = true;
        });
      await new Promise((r) => setTimeout(r, 500));
      expect(settled).toBe(false);
      await archiver.finish();
      await exportAttempt;
      expect(rejected).toBe("P0003");
      expect(await archived(id)).toBeDefined();
    });

    test("two concurrent manual archives (Office + Lohn on an applicant exported meanwhile) record exactly one archive", async () => {
      const id = await applicant();
      await markWorkflowExported(id);
      const results = await Promise.all([lohnArchive(lohnMannheim, id), officeArchive(officeMannheim, id)]);
      const outcomes = results.map((r) => (r.error ? "error" : (r.data as { outcome: string }[])[0].outcome));
      expect(outcomes).toEqual(["archived", "exported_to_lohn"]);
      expect((await dbPool.query("select count(*)::int as n from public.applicant_archive_events where applicant_id = $1", [id])).rows[0].n).toBe(1);
    });
  });

  describe("direct access", () => {
    test("the archive functions are callable by service_role only; anon and authenticated cannot call them", async () => {
      const { rows } = await dbPool.query(
        `select p.proname,
                has_function_privilege('anon', p.oid, 'execute') as anon,
                has_function_privilege('authenticated', p.oid, 'execute') as authenticated,
                has_function_privilege('service_role', p.oid, 'execute') as service_role
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public' and p.proname in ('office_archive_applicant', 'lohn_archive_applicant', 'internal_applicant_exported_to_lohn')
         order by p.proname`,
      );
      expect(rows.map((r) => [r.proname, r.anon, r.authenticated, r.service_role])).toEqual([
        ["internal_applicant_exported_to_lohn", false, false, false],
        ["lohn_archive_applicant", false, false, true],
        ["office_archive_applicant", false, false, true],
      ]);
    });
  });
});
