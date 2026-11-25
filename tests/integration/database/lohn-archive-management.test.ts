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

// Archive management belongs to Lohn (20261128110000_lohn_archive_management.sql): Archivieren, Wiederherstellen and
// Prüfung abschließen as lohn_* functions. Branch comes from lohn_users in the database; an Office identity cannot
// use them; the lifecycle rules (retention calculations, stages, flags) are those of the Office functions.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type View = "archive" | "retention" | "deletion_review";
type Item = Record<string, unknown> & { applicant_id: string; lifecycle_stage: string; days_archived?: number | string };
const FLAGS = "('auto_archive_enabled', 'retention_handoff_enabled', 'retention_deletion_enabled', 'lifecycle_routing_enabled')";

describe.skipIf(!hasIsolatedTestEnvironment)("Lohn archive management", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const lohnMannheimEmail = generateSyntheticLohnEmail();
  const lohnHannoverEmail = generateSyntheticLohnEmail();
  let officeUserId: string;
  let lohnMannheim: string;
  let lohnHannover: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    lohnMannheim = (await ensureTestLohnUser(client, { email: lohnMannheimEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    lohnHannover = (await ensureTestLohnUser(client, { email: lohnHannoverEmail, password: "Test-Password-1!", branch: "Hannover" })).userId;
  });

  afterEach(async () => {
    await dbPool.query(`update public.applicant_lifecycle_settings set value = 'false' where key in ${FLAGS}`);
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestLohnUser(client, lohnMannheimEmail);
    await deleteTestLohnUser(client, lohnHannoverEmail);
    await dbPool.end();
  });

  /** Lohn only handles exported applicants: mark the applicant as exported to Lohn (Office workflow status). */
  async function markExported(id: string) {
    await dbPool.query(
      `insert into public.applicant_office_workflow (applicant_id, status) values ($1, 'exported')
       on conflict (applicant_id) do update set status = 'exported'`,
      [id],
    );
  }

  async function applicant(options: { withDocuments?: boolean; branch?: "Mannheim" | "Hannover"; notExported?: boolean } = {}): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", ...(options.branch ? { branch: options.branch } : {}) }));
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() - interval '1 hour' where id = $1", [applicantId]);
    await dbPool.query("update public.applicant_profiles set is_eu_citizen = true, current_status = null where applicant_id = $1", [applicantId]);
    expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
    if (!options.withDocuments) {
      await dbPool.query(
        `insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id)
         select r.id, r.applicant_id from public.applicant_document_requirements r where r.applicant_id = $1 on conflict do nothing`,
        [applicantId],
      );
    }
    if (!options.notExported) await markExported(applicantId);
    return applicantId;
  }

  const archive = (userId: string | null, id: string, reason = "Test") => client.rpc("lohn_archive_applicant", { p_lohn_user_id: userId, p_applicant_id: id, p_reason: reason });
  const restore = (userId: string | null, id: string) => client.rpc("lohn_restore_applicant", { p_lohn_user_id: userId, p_applicant_id: id });
  const resolve = (userId: string | null, id: string, note = "Geprüft") => client.rpc("lohn_resolve_retention_review", { p_lohn_user_id: userId, p_applicant_id: id, p_note: note });
  const outcomeOf = (result: { data: unknown; error: unknown }) => ((expectRpcSuccess(result as never) as { outcome: string }[])[0].outcome);

  async function inStage(id: string, days: number) {
    await dbPool.query(
      `update public.applicant_archives set archived_at = now() - ($2::numeric * interval '1 day'), inactive_since = now() - (($2::numeric + 5) * interval '1 day') where applicant_id = $1`,
      [id, days],
    );
    await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'lifecycle_routing_enabled'");
    expectRpcSuccess(await client.rpc("internal_run_applicant_lifecycle_routing", { p_batch_size: 100, p_applicant_ids: [id] }));
  }

  async function lohnList(userId: string, view: View, search: string | null = null) {
    const row = (
      expectRpcSuccess(
        await client.rpc("lohn_list_archived_applicants", { p_lohn_user_id: userId, p_search: search, p_operational_outcome: null, p_page: 1, p_page_size: 100, p_view: view }),
      ) as { items: Item[] }[]
    )[0];
    return row.items;
  }

  async function archiveRow(id: string) {
    return (await dbPool.query("select source, archived_by, reason from public.applicant_archives where applicant_id = $1", [id])).rows[0] as
      | { source: string; archived_by: string | null; reason: string | null }
      | undefined;
  }

  describe("Archivieren", () => {
    test("archives an applicant of the caller's branch, records the Lohn user and the reason, and deletes nothing", async () => {
      const id = await applicant({ withDocuments: true });
      const documentsBefore = (await dbPool.query("select count(*)::int as n from public.applicant_document_requirements where applicant_id = $1", [id])).rows[0].n;

      expect(outcomeOf(await archive(lohnMannheim, id, "  Nicht mehr aktuell  "))).toBe("archived");

      expect(await archiveRow(id)).toEqual({ source: "manual", archived_by: lohnMannheim, reason: "Nicht mehr aktuell" });
      const events = await dbPool.query("select event_type, actor, reason from public.applicant_archive_events where applicant_id = $1", [id]);
      expect(events.rows).toEqual([{ event_type: "archived", actor: lohnMannheim, reason: "Nicht mehr aktuell" }]);
      expect((await dbPool.query("select count(*)::int as n from public.applicant_document_requirements where applicant_id = $1", [id])).rows[0].n).toBe(documentsBefore);
      expect((await dbPool.query("select 1 from public.applicants where id = $1", [id])).rowCount).toBe(1);
    });

    test("is idempotent and visible in the Lohn Archiv of the same branch only", async () => {
      const id = await applicant();
      expect(outcomeOf(await archive(lohnMannheim, id))).toBe("archived");
      expect(outcomeOf(await archive(lohnMannheim, id))).toBe("already_archived");
      expect((await dbPool.query("select count(*)::int as n from public.applicant_archive_events where applicant_id = $1", [id])).rows[0].n).toBe(1);
      expect((await lohnList(lohnMannheim, "archive", id)).map((i) => i.applicant_id)).toEqual([id]);
      expect(await lohnList(lohnHannover, "archive", id)).toEqual([]);
    });

    test("an applicant that has not been exported to Lohn is 'not found' for Lohn (Office archives those)", async () => {
      const id = await applicant({ notExported: true });
      expectRpcError(await archive(lohnMannheim, id), "P0002");
      expect(await archiveRow(id)).toBeUndefined();
    });

    test("a reason is mandatory and limited to 500 characters (P0004)", async () => {
      const id = await applicant();
      expectRpcError(await archive(lohnMannheim, id, "   "), "P0004");
      expectRpcError(await archive(lohnMannheim, id, "x".repeat(501)), "P0004");
      expect(await archiveRow(id)).toBeUndefined();
    });

    test("branch isolation: another branch's Lohn user, an Office id, an unknown id and null change nothing", async () => {
      const id = await applicant();
      expectRpcError(await archive(lohnHannover, id), "P0002");
      for (const caller of [officeUserId, randomUUID(), null]) expectRpcError(await archive(caller, id), "42501");
      expect(await archiveRow(id)).toBeUndefined();
      expectRpcError(await archive(lohnMannheim, randomUUID()), "P0002");
    });

    test("is refused while a zvoove export is in flight", async () => {
      const id = await applicant();
      await dbPool.query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status) values ($1, 'p-1', 'pending')", [id]);
      expect(outcomeOf(await archive(lohnMannheim, id))).toBe("export_in_flight");
      expect(await archiveRow(id)).toBeUndefined();
    });
  });

  describe("Wiederherstellen", () => {
    test("restores, records the Lohn user, keeps the history, and is idempotent", async () => {
      const id = await applicant();
      await archive(lohnMannheim, id, "Test");

      expect(outcomeOf(await restore(lohnMannheim, id))).toBe("restored");

      expect(await archiveRow(id)).toBeUndefined();
      const events = await dbPool.query("select event_type, actor from public.applicant_archive_events where applicant_id = $1 order by created_at", [id]);
      expect(events.rows.map((e) => e.event_type)).toEqual(["archived", "restored"]);
      expect(events.rows[1].actor).toBe(lohnMannheim);
      const activity = await dbPool.query("select actor from public.applicant_office_activity_events where applicant_id = $1 and event_type = 'restored'", [id]);
      expect(activity.rows).toEqual([{ actor: lohnMannheim }]);
      expect(outcomeOf(await restore(lohnMannheim, id))).toBe("not_archived");
    });

    test("a restored applicant is no longer in any Lohn archive view", async () => {
      const id = await applicant();
      await archive(lohnMannheim, id);
      await restore(lohnMannheim, id);
      for (const view of ["archive", "retention", "deletion_review"] as const) expect((await lohnList(lohnMannheim, view, id)).map((i) => i.applicant_id)).toEqual([]);
    });

    test("branch isolation and caller checks", async () => {
      const id = await applicant();
      await archive(lohnMannheim, id);
      expectRpcError(await restore(lohnHannover, id), "P0002");
      for (const caller of [officeUserId, randomUUID(), null]) expectRpcError(await restore(caller, id), "42501");
      expect(await archiveRow(id)).toBeDefined();
    });

    test("an Office user can no longer drive the lifecycle through the Lohn functions, and a Lohn id is no Office identity", async () => {
      const id = await applicant();
      await archive(lohnMannheim, id);
      expectRpcError(
        await client.rpc("office_restore_applicant", { p_applicant_id: id, p_office_user_id: lohnMannheim, p_office_branch: "Mannheim" }),
        "P0002",
      );
      expect(await archiveRow(id)).toBeDefined();
    });
  });

  describe("Prüfung abschließen (Aufbewahrung)", () => {
    async function inRetention() {
      const id = await applicant({ withDocuments: true });
      await archive(lohnMannheim, id);
      await inStage(id, 40);
      return id;
    }

    test("resolves the open review once, records the Lohn user and note, and keeps the person in Aufbewahrung while something is open", async () => {
      const id = await inRetention();
      expect((await lohnList(lohnMannheim, "retention", id)).map((i) => i.lifecycle_stage)).toEqual(["retention"]);

      expect(outcomeOf(await resolve(lohnMannheim, id, "  Unterlagen fehlen dauerhaft "))).toBe("resolved");

      const stored = await dbPool.query("select status, resolution_kind, resolved_by, resolution_note from public.applicant_retention_reviews where applicant_id = $1", [id]);
      expect(stored.rows).toEqual([{ status: "resolved", resolution_kind: "office", resolved_by: lohnMannheim, resolution_note: "Unterlagen fehlen dauerhaft" }]);
      // still archived and still in Aufbewahrung: closing the review resolves nothing about the missing documents
      expect(await archiveRow(id)).toBeDefined();
      expect((await lohnList(lohnMannheim, "retention", id)).map((i) => i.lifecycle_stage)).toEqual(["retention"]);
      expect(outcomeOf(await resolve(lohnMannheim, id))).toBe("already_resolved");
    });

    test("concurrent completions record exactly one review", async () => {
      const id = await inRetention();
      const results = await Promise.all(Array.from({ length: 5 }, () => resolve(lohnMannheim, id)));
      const outcomes = results.map(outcomeOf);
      expect(outcomes.filter((o) => o === "resolved")).toHaveLength(1);
      expect(outcomes.filter((o) => o === "already_resolved")).toHaveLength(4);
      expect((await dbPool.query("select count(*)::int as n from public.applicant_retention_reviews where applicant_id = $1 and status = 'resolved'", [id])).rows[0].n).toBe(1);
    });

    test("a note is mandatory and limited to 500 characters; a non-archived applicant has nothing to resolve", async () => {
      const id = await inRetention();
      expectRpcError(await resolve(lohnMannheim, id, " "), "P0004");
      expectRpcError(await resolve(lohnMannheim, id, "x".repeat(501)), "P0004");
      const active = await applicant();
      expect(outcomeOf(await resolve(lohnMannheim, active))).toBe("not_archived");
    });

    test("an applicant without anything outstanding is 'not_outstanding'", async () => {
      const id = await applicant();
      await archive(lohnMannheim, id);
      await inStage(id, 40);
      expect(outcomeOf(await resolve(lohnMannheim, id))).toBe("not_outstanding");
    });

    test("branch isolation and caller checks", async () => {
      const id = await inRetention();
      expectRpcError(await resolve(lohnHannover, id), "P0002");
      for (const caller of [officeUserId, randomUUID(), null]) expectRpcError(await resolve(caller, id), "42501");
      expect((await dbPool.query("select 1 from public.applicant_retention_reviews where applicant_id = $1 and status = 'resolved'", [id])).rowCount).toBe(0);
    });
  });

  describe("lifecycle policy is untouched", () => {
    test("retention calculations are the Office ones: the Lohn item equals the Office item (names aside) for a managed applicant", async () => {
      const id = await applicant();
      await archive(lohnMannheim, id);
      await inStage(id, 40);
      const office = (
        expectRpcSuccess(
          await client.rpc("office_list_archived_applicants", { p_search: id, p_operational_outcome: null, p_page: 1, p_page_size: 100, p_office_branch: "Mannheim", p_view: "deletion_review" }),
        ) as { items: Item[] }[]
      )[0].items[0];
      const lohn = (await lohnList(lohnMannheim, "deletion_review", id))[0];
      expect(lohn.lifecycle_stage).toBe("deletion_review");
      expect(lohn.days_archived).toEqual(office.days_archived);
      expect(lohn.archived_at).toEqual(office.archived_at);
    });

    test("no operation enables automatic archiving, the retention handoff, deletion or routing, and nothing is deleted", async () => {
      const id = await applicant({ withDocuments: true });
      await archive(lohnMannheim, id);
      await restore(lohnMannheim, id);
      await archive(lohnMannheim, id);
      await resolve(lohnMannheim, id);
      const { rows } = await dbPool.query(`select key, value from public.applicant_lifecycle_settings where key in ${FLAGS} order by key`);
      expect(rows.every((r) => r.value === "false"), JSON.stringify(rows)).toBe(true);
      expect((await dbPool.query("select 1 from public.applicants where id = $1", [id])).rowCount).toBe(1);
    });

    test("the three functions are callable by service_role only, never by anon or authenticated", async () => {
      const { rows } = await dbPool.query(
        `select p.proname,
                has_function_privilege('anon', p.oid, 'execute') as anon,
                has_function_privilege('authenticated', p.oid, 'execute') as authenticated,
                has_function_privilege('service_role', p.oid, 'execute') as service_role
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public' and p.proname in ('lohn_archive_applicant', 'lohn_restore_applicant', 'lohn_resolve_retention_review')`,
      );
      expect(rows).toHaveLength(3);
      for (const row of rows) expect([row.proname, row.anon, row.authenticated, row.service_role]).toEqual([row.proname, false, false, true]);
    });
  });
});
