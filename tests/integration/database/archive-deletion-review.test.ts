import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

// Package 1c (20261123090000_archive_deletion_review_view.sql): the third Archive box "Löschprüfung".
// Real database predicates and transitions. ready_for_review is review material, never a deletion release.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type Item = {
  applicant_id: string;
  branch: string;
  archived_at: string;
  handoff_status: string | null;
  retention_handed_off_at: string | null;
  active_holds: number;
  review_history: unknown[];
};
type View = "archive" | "retention" | "deletion_review";

describe.skipIf(!hasIsolatedTestEnvironment)("Package 1c: Löschprüfung box", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  let officeUserId: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
  });

  afterEach(async () => {
    await dbPool.query("update public.applicant_lifecycle_settings set value = 'false' where key in ('auto_archive_enabled', 'retention_handoff_enabled', 'retention_deletion_enabled', 'lifecycle_routing_enabled')");
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await dbPool.end();
  });

  // ------------------------------------------------------------ fixtures

  async function submitted(firstName?: string): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", ...(firstName ? { firstName } : {}) }));
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() - interval '1 hour' where id = $1", [applicantId]);
    await dbPool.query("update public.applicant_profiles set is_eu_citizen = true, current_status = null where applicant_id = $1", [applicantId]);
    expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
    return applicantId;
  }
  /** Nothing unresolved: every requirement waived. */
  const waiveAll = (id: string) =>
    dbPool.query(
      `insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id)
       select r.id, r.applicant_id from public.applicant_document_requirements r where r.applicant_id = $1 on conflict do nothing`,
      [id],
    );
  const clean = async (firstName?: string) => {
    const id = await submitted(firstName);
    await waiveAll(id);
    return id;
  };
  const archive = (id: string) =>
    client.rpc("office_archive_applicant", { p_applicant_id: id, p_office_user_id: officeUserId, p_office_branch: "Mannheim", p_reason: "Test" });
  const archivedFor = async (id: string, days: number) => {
    expectRpcSuccess(await archive(id));
    await dbPool.query(
      `update public.applicant_archives
       set archived_at = now() - ($2::numeric * interval '1 day'), inactive_since = now() - (($2::numeric + 5) * interval '1 day')
       where applicant_id = $1`,
      [id, days],
    );
    await routeNow([id]);
  };
  const routeNow = async (ids: string[]) => {
    await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'lifecycle_routing_enabled'");
    return expectRpcSuccess(await client.rpc("internal_run_applicant_lifecycle_routing", { p_batch_size: 100, p_applicant_ids: ids }));
  };
  const enableHandoff = () => dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'retention_handoff_enabled'");
  const runJob = async (ids: string[]) =>
    (expectRpcSuccess(await client.rpc("internal_run_applicant_retention_handoff", { p_batch_size: 100, p_applicant_ids: ids })) as { mode: string; handed_off: number; failed: number }[])[0];
  const handoffStatus = async (id: string) =>
    (await dbPool.query("select status from public.applicant_retention_handoffs where applicant_id = $1 order by period_archived_at desc limit 1", [id])).rows[0]?.status as string | undefined;

  async function list(view: View, opts: { search?: string | null; branch?: string } = {}) {
    const row = (
      expectRpcSuccess(
        await client.rpc("office_list_archived_applicants", {
          p_search: opts.search ?? null,
          p_operational_outcome: null,
          p_page: 1,
          p_page_size: 100,
          p_office_branch: opts.branch ?? "Mannheim",
          p_view: view,
        }),
      ) as { items: Item[]; total_count: number | string }[]
    )[0];
    return { items: row.items, total: Number(row.total_count), ids: row.items.map((i) => i.applicant_id) };
  }
  async function overview(opts: { search?: string | null; branch?: string } = {}) {
    const row = (
      expectRpcSuccess(
        await client.rpc("office_get_archive_overview", { p_office_branch: opts.branch ?? "Mannheim", p_search: opts.search ?? null, p_operational_outcome: null }),
      ) as { archive_total: number | string; retention_total: number | string; deletion_review_total: number | string }[]
    )[0];
    return { archive: Number(row.archive_total), retention: Number(row.retention_total), deletion: Number(row.deletion_review_total) };
  }
  const gate = async (id: string) =>
    (expectRpcSuccess(await client.rpc("internal_retention_deletion_gate", { p_applicant_id: id })) as { permitted: boolean; reason: string }[])[0];
  const insertLegalHold = (id: string) => dbPool.query("insert into public.applicant_retention_holds (applicant_id, reason) values ($1, 'Rechtsstreit') returning id", [id]);
  // The database refuses new export attempts for archived applicants, and archiving refuses an in-flight
  // export, so a pending attempt on an archived applicant is legacy / repaired data. The fixture bypasses
  // the guard trigger for this one session only.
  async function insertPendingExport(id: string) {
    const c = await dbPool.connect();
    try {
      await c.query("set session_replication_role = replica");
      return await c.query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, created_at) values ($1, 'p-1', 'pending', now()) returning id", [id]);
    } finally {
      await c.query("reset session_replication_role").catch(() => undefined);
      c.release();
    }
  }

  /** Archived 40 days ago, nothing unresolved, handoff ready_for_review (job run with its flag on). */
  async function ready(firstName?: string): Promise<string> {
    const id = await clean(firstName);
    await archivedFor(id, 40);
    await enableHandoff();
    await runJob([id]);
    expect(await handoffStatus(id)).toBe("ready_for_review");
    return id;
  }

  // ------------------------------------------------------------- membership

  describe("who is in Löschprüfung", () => {
    test("a ready_for_review handoff with nothing unresolved, no hold and no export in flight is listed", async () => {
      const id = await ready();
      const res = await list("deletion_review");
      expect(res.ids).toContain(id);
      const item = res.items.find((i) => i.applicant_id === id)!;
      expect(item).toMatchObject({ branch: "Mannheim", handoff_status: "ready_for_review", active_holds: 0 });
      expect(item.retention_handed_off_at).not.toBeNull();
      expect(new Date(item.archived_at).getTime()).toBeLessThan(Date.now());
    });

    test("the three boxes agree with their tables; each applicant has exactly one location", async () => {
      const marker = `Lp${randomUUID().slice(0, 6)}`;
      const lp = await ready(`${marker}A`);
      const withIssue = await submitted(`${marker}B`);
      await archivedFor(withIssue, 40);
      const noHandoff = await clean(`${marker}C`);
      await archivedFor(noHandoff, 40);
      const recent = await clean(`${marker}D`);
      expect((await archive(recent)).error).toBeNull();
      await runJob([withIssue, recent]); // noHandoff is deliberately never assessed

      const [archiv, retention, deletion, counts] = [
        await list("archive", { search: marker }),
        await list("retention", { search: marker }),
        await list("deletion_review", { search: marker }),
        await overview({ search: marker }),
      ];
      expect(counts).toEqual({ archive: archiv.total, retention: retention.total, deletion: deletion.total });
      // Löschprüfung membership is the lifecycle stage (clean + 35 days), not the persisted handoff row
      expect(deletion.ids.sort()).toEqual([lp, noHandoff].sort());
      expect(retention.ids).toEqual([withIssue]);
      expect(archiv.ids).toEqual([recent]);
      for (const id of [...retention.ids, ...deletion.ids]) expect(archiv.ids).not.toContain(id);
      expect(retention.ids.filter((id) => deletion.ids.includes(id))).toEqual([]);
      expect(counts).toEqual({ archive: 1, retention: 1, deletion: 2 });
    });

    test("a clean applicant is routed to Löschprüfung without a handoff row; the deletion gate still refuses", async () => {
      const id = await clean();
      await archivedFor(id, 60);
      const run = await runJob([id]); // flag off: evaluates only, writes nothing
      expect(run.mode).toBe("evaluate");
      expect(await handoffStatus(id)).toBeUndefined();
      expect((await list("deletion_review")).ids).toContain(id);
      expect((await list("retention")).ids).not.toContain(id);
      expect(await gate(id)).toEqual({ permitted: false, reason: "deletion_not_authorized" });
    });

    test("an applicant with an unresolved issue is Retention, never Löschprüfung, even with a ready_for_review handoff row", async () => {
      const id = await submitted();
      await archivedFor(id, 40);
      await dbPool.query("insert into public.applicant_retention_handoffs (applicant_id, period_archived_at, status, assessment) select applicant_id, archived_at, 'ready_for_review', '{}'::jsonb from public.applicant_archives where applicant_id = $1", [id]);
      expect((await list("deletion_review")).ids).not.toContain(id);
      expect((await list("retention")).ids).toContain(id);
    });

    test("branch isolation: another branch sees none of it, and each branch's box equals its table", async () => {
      const id = await ready();
      expect((await list("deletion_review", { branch: "Hannover" })).ids).not.toContain(id);
      expect((await list("archive", { branch: "Hannover" })).ids).not.toContain(id);
      const hannover = await overview({ branch: "Hannover" });
      expect((await list("deletion_review", { branch: "Hannover" })).total).toBe(hannover.deletion);
      const mannheim = await overview();
      expect(mannheim.deletion).toBeGreaterThanOrEqual(1);
      expect((await list("deletion_review")).total).toBe(mannheim.deletion);
    });

    test("an Office-resolved review with documents still missing stays out of Löschprüfung (unresolved issues remain)", async () => {
      const id = await submitted();
      await archivedFor(id, 40);
      await enableHandoff();
      await runJob([id]);
      expect(await handoffStatus(id)).toBe("blocked_hold");
      expectRpcSuccess(await client.rpc("office_resolve_retention_review", { p_applicant_id: id, p_office_user_id: officeUserId, p_office_branch: "Mannheim", p_note: "Geprüft" }));
      await runJob([id]); // hold released: the handoff becomes ready_for_review
      expect(await handoffStatus(id)).toBe("ready_for_review");
      expect((await list("deletion_review")).ids).not.toContain(id); // the document is still missing
      expect((await list("retention")).ids).toContain(id); // review closed, issue open: still Aufbewahrung
      expect((await list("archive")).ids).not.toContain(id);
    });
  });

  // -------------------------------------------------------------- freshness

  describe("the box can never show a stale or incorrectly eligible applicant", () => {
    test("a legal hold placed after ready_for_review removes the applicant at once; the job then refreshes the status both ways", async () => {
      const id = await ready();
      expect((await list("deletion_review")).ids).toContain(id);
      const hold = await insertLegalHold(id);
      // live: no job needed
      expect((await list("deletion_review")).ids).not.toContain(id);
      expect((await overview()).deletion).toBe((await list("deletion_review")).total);
      expect(await handoffStatus(id)).toBe("ready_for_review"); // persisted status is stale until the job runs
      await runJob([id]);
      expect(await handoffStatus(id)).toBe("blocked_hold");
      await dbPool.query("update public.applicant_retention_holds set released_at = now() where id = $1", [hold.rows[0].id]);
      expect((await list("deletion_review")).ids).toContain(id); // the box re-validates live: hold released, listed again
      await runJob([id]);
      expect(await handoffStatus(id)).toBe("ready_for_review");
      expect((await list("deletion_review")).ids).toContain(id);
      expect((await handoffRows(id))).toHaveLength(1); // one handoff, never duplicated
    });

    test("a system retention hold is excluded too", async () => {
      const id = await ready();
      await dbPool.query(
        "insert into public.applicant_retention_holds (applicant_id, reason, kind, period_archived_at) select applicant_id, 'system', 'retention_review', archived_at from public.applicant_archives where applicant_id = $1",
        [id],
      );
      expect((await list("deletion_review")).ids).not.toContain(id);
    });

    test("an answered information request that needs Office action moves the applicant from Löschprüfung to Retention", async () => {
      const id = await ready();
      await dbPool.query(
        `insert into public.applicant_information_requests (applicant_id, message, recipient_email, request_key, token_hash, token_expires_at, answer, answered_at)
         values ($1, 'Frage', 'x@example.invalid', $2, $3, now() + interval '30 days', 'Antwort', now())`,
        [id, randomUUID(), createHash("sha256").update(randomUUID()).digest("hex")],
      );
      expect((await list("deletion_review")).ids).not.toContain(id);
      expect((await list("retention")).ids).toContain(id);
    });

    test("an export that is in flight excludes the applicant until it ends; the job refreshes the handoff", async () => {
      const id = await ready();
      const attempt = await insertPendingExport(id);
      expect((await list("deletion_review")).ids).not.toContain(id);
      await runJob([id]);
      expect(await handoffStatus(id)).toBe("blocked_export");
      await dbPool.query("update public.applicant_zvoove_export_attempts set status = 'failed', resolved_at = now() where id = $1", [attempt.rows[0].id]);
      await runJob([id]);
      expect(await handoffStatus(id)).toBe("ready_for_review");
      expect((await list("deletion_review")).ids).toContain(id);
    });

    test("restore removes the applicant everywhere; a new archive period needs a new handoff", async () => {
      const id = await ready();
      expectRpcSuccess(await client.rpc("office_restore_applicant", { p_applicant_id: id, p_office_user_id: officeUserId, p_office_branch: "Mannheim" }));
      for (const view of ["archive", "retention", "deletion_review"] as View[]) expect((await list(view)).ids).not.toContain(id);
      expect((await dbPool.query("select period_closed_at from public.applicant_retention_handoffs where applicant_id = $1", [id])).rows[0].period_closed_at).not.toBeNull();

      expect((await archive(id)).error).toBeNull();
      expect((await list("deletion_review")).ids).not.toContain(id); // a new period starts in Archiv
      await dbPool.query(
        "update public.applicant_archives set archived_at = now() - interval '40 days', inactive_since = now() - interval '45 days' where applicant_id = $1",
        [id],
      );
      await routeNow([id]);
      await runJob([id]);
      expect((await list("deletion_review")).ids).toContain(id);
      expect(await handoffRows(id)).toHaveLength(2);
    });
  });

  // ------------------------------------------------------ no deletion path

  describe("ready_for_review is not a deletion release", () => {
    test("the deletion gate still refuses a listed applicant; the flag is off", async () => {
      const id = await ready();
      expect((await list("deletion_review")).ids).toContain(id);
      expect(await gate(id)).toEqual({ permitted: false, reason: "deletion_not_authorized" });
      const flags = await dbPool.query("select value from public.applicant_lifecycle_settings where key = 'retention_deletion_enabled'");
      expect(flags.rows).toEqual([{ value: "false" }]);
    });

    test("a legal hold turns the gate to legal_hold, and the box already excluded the applicant", async () => {
      const id = await ready();
      await insertLegalHold(id);
      expect(await gate(id)).toEqual({ permitted: false, reason: "legal_hold" });
      expect((await list("deletion_review")).ids).not.toContain(id);
    });

    test("the read functions are stable (read-only) and no archive, retention or Löschprüfung function can delete an applicant", async () => {
      const stable = await dbPool.query(
        `select proname, provolatile from pg_proc
         where pronamespace = 'public'::regnamespace and proname in ('internal_deletion_review_candidates', 'internal_retention_review_candidates',
           'internal_archive_scope', 'office_get_archive_overview', 'office_list_archived_applicants', 'internal_office_open_issues') order by 1`,
      );
      expect(stable.rows.length).toBe(6);
      for (const row of stable.rows) expect({ fn: row.proname, volatility: row.provolatile }).toEqual({ fn: row.proname, volatility: "s" });

      const writers = await dbPool.query(
        `select proname from pg_proc
         where pronamespace = 'public'::regnamespace
           and (proname like '%archiv%' or proname like '%retention%' or proname like '%deletion_review%')
           and (prosrc ~* 'delete\\s+from\\s+public\\.applicants' or prosrc ~* 'truncate' or prosrc ~* 'delete\\s+from\\s+storage')`,
      );
      expect(writers.rows).toEqual([]);
    });

    test("an unknown view is refused", async () => {
      expectRpcError(
        await client.rpc("office_list_archived_applicants", { p_search: null, p_operational_outcome: null, p_page: 1, p_page_size: 10, p_office_branch: "Mannheim", p_view: "delete" }),
        "P0004",
      );
    });
  });

  // -------------------------------------------------------- compatibility

  test("the three-column overview and the old five-argument list call keep working; privileges are unchanged", async () => {
    const id = await clean();
    expect((await archive(id)).error).toBeNull();
    const counts = await overview();
    expect(Object.keys(counts).sort()).toEqual(["archive", "deletion", "retention"]);
    const rows = expectRpcSuccess(
      await client.rpc("office_list_archived_applicants", { p_search: null, p_operational_outcome: null, p_page: 1, p_page_size: 100, p_office_branch: "Mannheim" }),
    ) as { items: Item[] }[];
    expect(rows[0].items.map((i) => i.applicant_id)).toContain(id);

    const { rows: acl } = await dbPool.query(
      `select p.proname,
              has_function_privilege('anon', p.oid, 'execute') as anon_exec,
              has_function_privilege('authenticated', p.oid, 'execute') as auth_exec,
              has_function_privilege('service_role', p.oid, 'execute') as service_exec
       from pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and p.proname in ('internal_deletion_review_candidates', 'internal_archive_scope', 'office_get_archive_overview', 'office_list_archived_applicants', 'internal_run_applicant_retention_handoff')
       order by 1`,
    );
    for (const r of acl) expect({ fn: r.proname, anon: r.anon_exec, authenticated: r.auth_exec }).toEqual({ fn: r.proname, anon: false, authenticated: false });
    expect(acl.find((r) => r.proname === "office_get_archive_overview")!.service_exec).toBe(true);
    expect(acl.find((r) => r.proname === "office_list_archived_applicants")!.service_exec).toBe(true);
    expect(acl.find((r) => r.proname === "internal_deletion_review_candidates")!.service_exec).toBe(false);
  });

  async function handoffRows(id: string) {
    return (await dbPool.query("select status from public.applicant_retention_handoffs where applicant_id = $1", [id])).rows;
  }
});
