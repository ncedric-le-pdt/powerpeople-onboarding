import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcSuccess } from "../../helpers/rpc";
import { markLohnCompleted, openLohnArchiveRuleWindow, setLohnArchiveRuleEffectiveAt } from "../../helpers/lohn-fixtures";
import { randomBytes, randomUUID } from "node:crypto";

// Release-safety checks for applicant lifecycle v2: deployment guard, behaviour while the Gate B timer is active,
// compatibility of the previous build's call shapes, reconciliation of 22 Gate B archive rows, activity semantics
// per stage, and the tested recovery script.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const DAY = 24 * 3600 * 1000;
const root = process.cwd();
const migrationSql = readFileSync(join(root, "supabase/migrations/20261125090000_applicant_lifecycle_v2.sql"), "utf8");
const rollbackSql = readFileSync(join(root, "docs/applicant-lifecycle-v2-rollback.sql"), "utf8");

describe.skipIf(!hasIsolatedTestEnvironment)("applicant lifecycle v2: release safety", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  let officeUserId: string;
  let originalEffectiveAt: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    originalEffectiveAt = await openLohnArchiveRuleWindow(dbPool);
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
  });
  afterEach(async () => {
    await dbPool.query(
      "update public.applicant_lifecycle_settings set value = 'false' where key in ('auto_archive_enabled', 'retention_handoff_enabled', 'retention_deletion_enabled', 'lifecycle_routing_enabled')",
    );
    await tracker.cleanup(client, dbPool);
  });
  afterAll(async () => {
    await setLohnArchiveRuleEffectiveAt(dbPool, originalEffectiveAt);
    await deleteTestOfficeUser(client, officeEmail);
    await dbPool.end();
  });

  // ---------------------------------------------------------------- fixtures
  async function submitted(first = "Rel", last = "Safety"): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", firstName: first, lastName: last }));
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() - interval '60 days' where id = $1", [applicantId]);
    await dbPool.query("update public.applicant_profiles set is_eu_citizen = true, current_status = null where applicant_id = $1", [applicantId]);
    expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
    return applicantId;
  }
  const waiveAll = (id: string) =>
    dbPool.query(
      `insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id)
       select r.id, r.applicant_id from public.applicant_document_requirements r where r.applicant_id = $1 on conflict do nothing`,
      [id],
    );
  const archive = async (id: string) =>
    expectRpcSuccess(await client.rpc("office_archive_applicant", { p_applicant_id: id, p_office_user_id: officeUserId, p_office_branch: "Mannheim", p_reason: "Test" }));
  const stage = async (id: string) =>
    (await dbPool.query("select lifecycle_stage from public.applicant_archives where applicant_id = $1", [id])).rows[0]?.lifecycle_stage as string | undefined;
  const eventTypes = async (id: string) =>
    (await dbPool.query("select event_type from public.applicant_archive_events where applicant_id = $1 order by created_at, id", [id])).rows.map((r) => r.event_type as string);
  const route = async (ids: string[]) => {
    await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'lifecycle_routing_enabled'");
    return expectRpcSuccess(await client.rpc("internal_run_applicant_lifecycle_routing", { p_batch_size: 100, p_applicant_ids: ids })) as { routed: number }[];
  };
  async function awaitingRequest(id: string) {
    await dbPool.query(
      `insert into public.applicant_information_requests (applicant_id, message, recipient_email, request_key, token_hash, token_expires_at)
       values ($1, 'Frage', 'x@example.invalid', $2, $3, now() + interval '30 days')`,
      [id, randomUUID(), randomBytes(32).toString("hex")],
    );
  }
  const queueIds = async () =>
    (expectRpcSuccess(await client.rpc("office_get_document_update_queue", { p_office_branch: "Mannheim" })) as { applicant_id: string; lifecycle_stage: string | null }[]);
  const listView = async (view: string) =>
    (expectRpcSuccess(await client.rpc("office_list_archived_applicants", { p_search: null, p_operational_outcome: null, p_page: 1, p_page_size: 100, p_office_branch: "Mannheim", p_view: view })) as {
      items: { applicant_id: string; open_issues: { reason: string }[] }[] }[])[0].items;

  /** A row as Gate B left it: archived, no stored inactivity start, stage 'archive'. */
  async function gateBArchived(id: string, archivedDaysAgo = 3) {
    await archive(id);
    await dbPool.query(
      "update public.applicant_archives set inactive_since = null, archived_at = now() - ($2::numeric * interval '1 day') where applicant_id = $1",
      [id, archivedDaysAgo],
    );
    await dbPool.query("update public.applicant_archive_events set period_archived_at = (select archived_at from public.applicant_archives where applicant_id = $1) where applicant_id = $1", [id]);
  }

  // ------------------------------------------------ 1) deployment guard
  describe("1) migration guard and the active archive timer", () => {
    const guard = migrationSql.slice(migrationSql.indexOf("do $guard$"), migrationSql.indexOf("$guard$;", migrationSql.indexOf("end\n$guard$")) + "$guard$;".length);

    test("the guard exists, and the migration refuses to run while auto_archive_enabled is true", async () => {
      expect(guard.startsWith("do $guard$")).toBe(true);
      await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'auto_archive_enabled'");
      await expect(dbPool.query(guard)).rejects.toMatchObject({ code: "P0001", message: expect.stringContaining("auto_archive_enabled is true") });
    });
    test("it runs with the timer disabled, or with an explicit acknowledgement", async () => {
      await expect(dbPool.query(guard)).resolves.toBeDefined(); // setting false (afterEach default)
      await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'auto_archive_enabled'");
      const c = await dbPool.connect();
      try {
        await c.query("select set_config('lifecycle.ack_archive_rule_change', 'yes', false)");
        await expect(c.query(guard)).resolves.toBeDefined();
      } finally {
        await c.query("reset lifecycle.ack_archive_rule_change").catch(() => undefined);
        c.release();
      }
    });
    test("with the timer's setting off the job only evaluates the Lohn-completed qualifying applicants and archives none", async () => {
      // 20261206090000: an exported applicant is selected only when Lohn completed it AND nothing is outstanding.
      const exportOld = async (id: string) => {
        await dbPool.query(
          `insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, scope, resolved_resource_type, resolved_zvoove_resource_id, resolved_at, created_at)
           values ($1, 'p-1', 'success', 'full', 'candidate', 'z-1', now() - interval '59 days', now() - interval '59 days')`,
          [id],
        );
        const c = await dbPool.connect();
        try {
          await c.query("set session_replication_role = replica");
          await c.query("update public.applicant_profiles set updated_at = now() - interval '61 days' where applicant_id = $1", [id]);
        } finally {
          await c.query("reset session_replication_role").catch(() => undefined);
          c.release();
        }
      };
      const open = await submitted(); // Lohn completed, but a required document is still outstanding: not selected
      await exportOld(open);
      await markLohnCompleted(dbPool, open, { waiveRequirements: false });
      const settled = await submitted(); // Lohn completed, everything resolved: selected, but the timer is off
      await exportOld(settled);
      await markLohnCompleted(dbPool, settled);
      const run = (expectRpcSuccess(await client.rpc("internal_run_applicant_auto_archive", { p_batch_size: 100, p_applicant_ids: [open, settled] })) as { mode: string; evaluated: number; archived: number }[])[0];
      expect(run).toMatchObject({ mode: "evaluate", evaluated: 1, archived: 0 });
      expect(await stage(open)).toBeUndefined();
      expect(await stage(settled)).toBeUndefined();
    });
  });

  // -------------------------------------- 2) previous build call shapes
  describe("2) the previous build's RPC calls and result shapes keep working", () => {
    test("every modified function accepts the old argument list and still returns the old fields", async () => {
      const id = await submitted("Old", "Build");
      await gateBArchived(id);
      const queue = expectRpcSuccess(await client.rpc("office_get_document_update_queue", { p_office_branch: "Mannheim" })) as Record<string, unknown>[];
      const entry = queue.find((q) => q.applicant_id === id)!;
      for (const key of ["applicant_id", "first_name", "last_name", "needs_review", "notification_failed", "last_activity_at", "documents", "workflow_status", "information_responses", "exported"]) expect(entry).toHaveProperty(key);

      const states = expectRpcSuccess(await client.rpc("office_get_archive_states", { p_applicant_ids: [id], p_office_branch: "Mannheim" })) as Record<string, unknown>[];
      for (const key of ["applicant_id", "archived_at", "archive_source", "archive_reason", "retention_status"]) expect(states[0]).toHaveProperty(key);

      const overview = (expectRpcSuccess(await client.rpc("office_get_archive_overview", { p_office_branch: "Mannheim" })) as Record<string, unknown>[])[0];
      for (const key of ["archive_total", "retention_total", "deletion_review_total"]) expect(overview).toHaveProperty(key);

      const list = (expectRpcSuccess(
        await client.rpc("office_list_archived_applicants", { p_search: null, p_operational_outcome: null, p_page: 1, p_page_size: 25, p_office_branch: "Mannheim" }),
      ) as { items: Record<string, unknown>[] }[])[0].items.find((i) => i.applicant_id === id)!;
      for (const key of ["archived_at", "archive_source", "archive_reason", "retention_review_due_at", "retention_status", "days_archived", "open_issues", "review_status", "review_history", "active_holds", "handoff_status"]) expect(list).toHaveProperty(key);

      expectRpcSuccess(await client.rpc("office_list_export_activity", { p_page: 1, p_page_size: 25, p_office_branch: "Mannheim" }));
      expectRpcSuccess(await client.rpc("office_list_document_reminder_history", { p_page: 1, p_page_size: 25, p_office_branch: "Mannheim" }));
      expectRpcSuccess(await client.rpc("office_list_applicants", { p_office_branch: "Mannheim", p_search: null, p_page: 1, p_page_size: 25 }));
      // the four-argument archive call of the previous build, and its job body
      const r = await dbPool.query("select public.internal_archive_applicant($1, 'manual', null, 'x') as r", [id]);
      expect(r.rows[0].r).toBe("already_archived");
      expectRpcSuccess(await client.rpc("internal_run_applicant_auto_archive", { p_batch_size: 1, p_applicant_ids: [id] }));
      expectRpcSuccess(await client.rpc("internal_office_lifecycle_preview", { p_applicant_ids: [id] }));
    });
  });

  // ------------------------------------------------ 3) reconciliation
  describe("3) reconciliation of the 22 Gate B archive rows", () => {
    test("no duplicate archive rows, audit history kept, historical inactivity credited once, every open issue stays reachable", async () => {
      const withDocIssue: string[] = [];
      const withAwaiting: string[] = [];
      const clean: string[] = [];
      for (let n = 0; n < 22; n += 1) {
        const id = await submitted(`Gate${String(n).padStart(2, "0")}`, "Bee");
        if (n < 8) withDocIssue.push(id);
        else if (n < 12) {
          await waiveAll(id);
          await awaitingRequest(id);
          withAwaiting.push(id);
        } else {
          await waiveAll(id);
          clean.push(id);
        }
      }
      const all = [...withDocIssue, ...withAwaiting, ...clean];
      for (const id of all) await gateBArchived(id);
      // some have earlier genuine applicant activity: 45 days ago (credit 45 instead of 60 days)
      const recentActivity = all.slice(0, 3);
      for (const id of recentActivity) {
        await dbPool.query("insert into public.applicant_office_activity_events (applicant_id, event_type, occurred_at) values ($1, 'applicant_data_correction', now() - interval '45 days')", [id]);
      }
      const snapshot = async () => ({
        rows: (await dbPool.query("select count(*)::int n from public.applicant_archives where applicant_id = any($1::uuid[])", [all])).rows[0].n as number,
        events: (await dbPool.query("select count(*)::int n from public.applicant_archive_events where applicant_id = any($1::uuid[])", [all])).rows[0].n as number,
      });
      const before = await snapshot();
      expect(before).toEqual({ rows: 22, events: 22 });

      // dry run writes nothing
      const dry = (await dbPool.query("select * from public.internal_reconcile_applicant_lifecycle(true, $1::uuid[])", [all])).rows;
      expect(dry).toHaveLength(22);
      expect(await snapshot()).toEqual(before);

      const first = (await dbPool.query("select * from public.internal_reconcile_applicant_lifecycle(false, $1::uuid[])", [all])).rows;
      const second = (await dbPool.query("select * from public.internal_reconcile_applicant_lifecycle(false, $1::uuid[])", [all])).rows;
      expect(first.filter((r) => r.outcome === "credited")).toHaveLength(22);
      expect(second).toHaveLength(0); // idempotent
      expect(await snapshot()).toEqual({ rows: 22, events: 44 }); // original 22 kept, exactly one credit event added each
      for (const id of all) expect(await eventTypes(id)).toEqual(["archived", "inactivity_credited"]);

      // credited inactivity: 60 days (submission) or 45 days (earlier applicant activity), never "since archiving"
      const inactiveDays = async (id: string) =>
        Math.round((Date.now() - new Date((await dbPool.query("select inactive_since from public.applicant_archives where applicant_id = $1", [id])).rows[0].inactive_since).getTime()) / DAY);
      for (const id of all) expect(await inactiveDays(id)).toBe(recentActivity.includes(id) ? 45 : 60);
      for (const id of all) expect(await stage(id)).toBe("archive"); // reconciliation does not move anyone

      // routing then places everyone straight away (>= 35 days): open work -> Aufbewahrung, otherwise Löschprüfung
      const routed = (await route(all))[0];
      expect(routed.routed).toBe(22);
      for (const id of [...withDocIssue, ...withAwaiting]) expect(await stage(id)).toBe("retention");
      for (const id of clean) expect(await stage(id)).toBe("deletion_review");

      // issue queues: every document / answered-request issue is in Aktualisierung with its location; awaiting
      // requests are shown on the Aufbewahrung rows (nothing for Office to do in Aktualisierung yet)
      const queue = await queueIds();
      for (const id of withDocIssue) expect(queue.find((q) => q.applicant_id === id)?.lifecycle_stage).toBe("retention");
      for (const id of clean) expect(queue.find((q) => q.applicant_id === id)).toBeUndefined();
      const retention = await listView("retention");
      for (const id of withAwaiting) {
        const item = retention.find((i) => i.applicant_id === id)!;
        expect(item.open_issues.map((o) => o.reason)).toContain("awaiting_applicant");
      }
      for (const id of withDocIssue) expect(retention.map((i) => i.applicant_id)).toContain(id);
      expect((await listView("deletion_review")).map((i) => i.applicant_id).filter((id) => all.includes(id)).sort()).toEqual([...clean].sort());
    });
  });

  // ------------------------------------------- 4) activity semantics
  describe("4) activity semantics per lifecycle stage", () => {
    async function inStage(target: "archive" | "retention" | "deletion_review"): Promise<string> {
      const id = await submitted();
      if (target === "deletion_review") await waiveAll(id);
      await archive(id);
      await dbPool.query("update public.applicant_archives set inactive_since = now() - interval '50 days', archived_at = now() - interval '15 days' where applicant_id = $1", [id]);
      if (target !== "archive") {
        await route([id]);
        expect(await stage(id)).toBe(target);
      } else {
        await dbPool.query("update public.applicant_archives set inactive_since = now() - interval '20 days' where applicant_id = $1", [id]);
      }
      return id;
    }
    const inactiveSince = async (id: string) => (await dbPool.query("select inactive_since from public.applicant_archives where applicant_id = $1", [id])).rows[0]?.inactive_since as Date | undefined;

    test.each(["archive", "retention", "deletion_review"] as const)("%s: Office-side processing neither reactivates nor restarts the clock", async (target) => {
      const id = await inStage(target);
      const since = await inactiveSince(id);
      for (const type of ["office_document_approved", "office_document_rejected", "office_document_requested", "lohn_document_approved", "lohn_document_rejected", "office_data_correction"]) {
        await dbPool.query("select public.internal_record_office_activity($1, $2)", [id, type]);
      }
      expect(await stage(id)).toBe(target);
      expect(await inactiveSince(id)).toEqual(since);
    });

    test.each(["archive", "retention", "deletion_review"] as const)("%s: a genuine applicant upload reactivates, closes the period and restarts the clock", async (target) => {
      const id = await inStage(target);
      await dbPool.query("select public.internal_record_office_activity($1, 'document_uploaded')", [id]);
      expect(await stage(id)).toBeUndefined();
      expect((await eventTypes(id)).at(-1)).toBe("reactivated");
      const q = new Date((await dbPool.query("select public.internal_applicant_qualifying_activity($1) t", [id])).rows[0].t as Date).getTime();
      expect(Date.now() - q).toBeLessThan(60_000);
    });

    test.each(["archive", "retention", "deletion_review"] as const)("%s: an explicit Office restore works and is audited", async (target) => {
      const id = await inStage(target);
      expectRpcSuccess(await client.rpc("office_restore_applicant", { p_applicant_id: id, p_office_user_id: officeUserId, p_office_branch: "Mannheim" }));
      expect(await stage(id)).toBeUndefined();
      expect((await eventTypes(id)).at(-1)).toBe("restored");
    });
  });

  // ------------------------------------------------------ 5) rollback
  describe("5) the recovery script", () => {
    async function runScript(extraSettings: Record<string, string> = {}) {
      const c = await dbPool.connect();
      try {
        await c.query("begin");
        for (const [k, v] of Object.entries(extraSettings)) await c.query("select set_config($1, $2, true)", [k, v]);
        await c.query(rollbackSql);
        return c; // caller inspects inside the transaction, then rolls back
      } catch (e) {
        await c.query("rollback").catch(() => undefined);
        c.release();
        throw e;
      }
    }

    test("restores the Gate B rules, switches routing off and changes no stage, row or audit event without a cut-off", async () => {
      const open = await submitted();
      const done = await submitted();
      await waiveAll(done);
      await archive(open);
      await archive(done);
      await dbPool.query("update public.applicant_archives set inactive_since = now() - interval '50 days' where applicant_id = any($1::uuid[])", [[open, done]]);
      await route([open, done]);
      const state = async (c: { query: (q: string, p?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }) =>
        (await c.query("select applicant_id, lifecycle_stage from public.applicant_archives where applicant_id = any($1::uuid[]) order by applicant_id", [[open, done]])).rows;
      const before = await state(dbPool);
      const eventsBefore = (await dbPool.query("select count(*)::int n from public.applicant_archive_events where applicant_id = any($1::uuid[])", [[open, done]])).rows[0].n;

      const c = await runScript();
      try {
        expect(await state(c)).toEqual(before);
        expect((await c.query("select count(*)::int n from public.applicant_archive_events where applicant_id = any($1::uuid[])", [[open, done]])).rows[0].n).toBe(eventsBefore);
        expect((await c.query("select value from public.applicant_lifecycle_settings where key = 'lifecycle_routing_enabled'")).rows[0].value).toBe("false");
        expect((await c.query("select value from public.applicant_lifecycle_settings where key = 'retention_deletion_enabled'")).rows[0].value).toBe("false");
        const flags = (await c.query("select event_type, reactivates from public.applicant_office_activity_event_types where event_type in ('office_document_approved','office_document_requested','document_uploaded','lohn_document_approved') order by 1")).rows;
        expect(flags).toEqual([
          { event_type: "document_uploaded", reactivates: true },
          { event_type: "lohn_document_approved", reactivates: false },
          { event_type: "office_document_approved", reactivates: true },
          { event_type: "office_document_requested", reactivates: true },
        ]);
        // Gate B eligibility is back: an exported applicant with open Office work is not due
        const def = async (q: { query: (sql: string) => Promise<{ rows: Record<string, string>[] }> }) =>
          (await q.query("select pg_get_functiondef('public.internal_applicants_due_for_auto_archive(timestamptz, integer, uuid[])'::regprocedure) d")).rows[0].d;
        expect(await def(c)).toContain("internal_applicant_has_open_office_work");
        expect(await def(c)).toContain("internal_office_last_activity");
      } finally {
        await c.query("rollback");
        c.release();
      }
      const v2 = (await dbPool.query("select pg_get_functiondef('public.internal_applicants_due_for_auto_archive(timestamptz, integer, uuid[])'::regprocedure) d")).rows[0].d as string;
      // the deployed rule is the Lohn rule (20261206090000), which supersedes both the Gate B and the v2 selection
      expect(v2).toContain("internal_lohn_work_states");
      expect(v2).toContain("internal_lohn_completed_since");
      // the rollback of the script itself: v2 rules are back
      expect((await dbPool.query("select reactivates from public.applicant_office_activity_event_types where event_type = 'office_document_approved'")).rows[0].reactivates).toBe(false);
    });

    test("with a cut-off only the rows routed after it go back, each with one audit event; earlier moves stay", async () => {
      const early = await submitted();
      const late = await submitted();
      for (const id of [early, late]) {
        await archive(id);
        await dbPool.query("update public.applicant_archives set inactive_since = now() - interval '50 days' where applicant_id = $1", [id]);
      }
      await route([early]);
      await dbPool.query("update public.applicant_archive_events set created_at = now() - interval '3 days' where applicant_id = $1 and event_type = 'stage_changed'", [early]);
      await route([late]);
      expect(await stage(early)).toBe("retention");
      expect(await stage(late)).toBe("retention");

      const c = await runScript({ "lifecycle.rewind_since": new Date(Date.now() - DAY).toISOString() });
      try {
        const rows = (await c.query("select applicant_id, lifecycle_stage from public.applicant_archives where applicant_id = any($1::uuid[])", [[early, late]])).rows;
        expect(rows.find((r) => r.applicant_id === late)!.lifecycle_stage).toBe("archive");
        expect(rows.find((r) => r.applicant_id === early)!.lifecycle_stage).toBe("retention");
        const rollbackEvents = (await c.query("select applicant_id, from_stage, to_stage from public.applicant_archive_events where trigger_event = 'rollback' and applicant_id = any($1::uuid[])", [[early, late]])).rows;
        expect(rollbackEvents).toEqual([{ applicant_id: late, from_stage: "retention", to_stage: "archive" }]);
        expect((await c.query("select count(*)::int n from public.applicant_archives where applicant_id = any($1::uuid[])", [[early, late]])).rows[0].n).toBe(2);
      } finally {
        await c.query("rollback");
        c.release();
      }
      expect(await stage(late)).toBe("retention"); // nothing was committed
    });

    test("the script contains no blanket stage reset, no delete and no drop", () => {
      expect(rollbackSql).not.toMatch(/delete\s+from/i);
      expect(rollbackSql).not.toMatch(/drop\s+(table|column|function)/i);
      expect(rollbackSql).not.toMatch(/retention_deletion_enabled'\s*;?\s*$/im);
    });
  });

  // ------------------------------------------------ 6) deletion
  describe("6) deletion stays impossible", () => {
    test("no function can delete an applicant through the lifecycle, the flag is off, the gate refuses in every stage", async () => {
      const clean = await submitted();
      await waiveAll(clean);
      const held = await submitted();
      for (const id of [clean, held]) {
        await archive(id);
        await dbPool.query("update public.applicant_archives set inactive_since = now() - interval '50 days' where applicant_id = $1", [id]);
      }
      await route([clean, held]);
      for (const id of [clean, held]) {
        const gate = (expectRpcSuccess(await client.rpc("internal_retention_deletion_gate", { p_applicant_id: id })) as { permitted: boolean }[])[0];
        expect(gate.permitted).toBe(false);
      }
      expect((await dbPool.query("select value from public.applicant_lifecycle_settings where key = 'retention_deletion_enabled'")).rows[0].value).toBe("false");
      const bad = await dbPool.query(
        `select proname from pg_proc where pronamespace = 'public'::regnamespace
           and (prosrc ~* 'delete\\s+from\\s+public\\.applicants' or prosrc ~* 'delete\\s+from\\s+storage' or prosrc ~* 'truncate')
           and proname ~* '(lifecycle|archiv|retention|reconcil|route|routing|deletion)'`,
      );
      expect(bad.rows).toEqual([]);
      // even with the deletion flag switched on the gate stays closed (no handoff, no executing function exists)
      await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'retention_deletion_enabled'");
      const open = (expectRpcSuccess(await client.rpc("internal_retention_deletion_gate", { p_applicant_id: held })) as { permitted: boolean }[])[0];
      expect(open.permitted).toBe(false);
    });
  });
});
