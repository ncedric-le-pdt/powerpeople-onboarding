import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { createExportedApplicantForTest, markLohnCompleted, openLohnArchiveRuleWindow, setLohnArchiveRuleEffectiveAt } from "../../helpers/lohn-fixtures";
import { expectRpcSuccess } from "../../helpers/rpc";

// Applicant lifecycle v2 (20261125090000): Bewerber:innen -> Archiv -> Aufbewahrung | Löschprüfung, with the
// historical inactivity credit, independent issue visibility, name search and the manual reconciliation.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const DAY = 24 * 3600 * 1000;
const DOC = "infection_protection_instruction";

type Stage = "archive" | "retention" | "deletion_review";
type QueueRow = { applicant_id: string; first_name: string; last_name: string; lifecycle_stage: Stage | null; documents: { document_type: string }[] };

describe.skipIf(!hasIsolatedTestEnvironment)("applicant lifecycle v2", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const otherEmail = generateSyntheticOfficeEmail();
  let officeUserId: string;
  let otherUserId: string;
  let originalEffectiveAt: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    originalEffectiveAt = await openLohnArchiveRuleWindow(dbPool);
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    otherUserId = (await ensureTestOfficeUser(client, { email: otherEmail, password: "Test-Password-1!", branch: "Hannover" })).userId;
  });

  afterEach(async () => {
    await dbPool.query(
      "update public.applicant_lifecycle_settings set value = 'false' where key in ('auto_archive_enabled', 'retention_handoff_enabled', 'retention_deletion_enabled', 'lifecycle_routing_enabled')",
    );
    const ids = tracker.getTrackedApplicantIds();
    if (ids.length > 0) {
      await dbPool.query(
        `delete from public.applicant_zvoove_document_exports
         where applicant_document_id in (select id from public.applicant_documents where applicant_id = any($1::uuid[]))`,
        [ids],
      );
    }
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await setLohnArchiveRuleEffectiveAt(dbPool, originalEffectiveAt);
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestOfficeUser(client, otherEmail);
    await dbPool.end();
  });

  // ------------------------------------------------------------ fixtures

  async function submitted(first = "Lena", last = "Test"): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", firstName: first, lastName: last }));
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() - interval '1 hour' where id = $1", [applicantId]);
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
  // Fixtures archive EXPORTED applicants. Since 20261128120000 the Office RPC refuses those (only Lohn may archive them),
  // so the fixture falls back to the internal archive step Lohn's function uses (same rules, incl. export_in_flight).
  const archive = async (id: string) => {
    const result = expectRpcSuccess(await client.rpc("office_archive_applicant", { p_applicant_id: id, p_office_user_id: officeUserId, p_office_branch: "Mannheim", p_reason: "Test" })) as { outcome: string }[];
    if (result[0]?.outcome !== "exported_to_lohn") return result;
    return (await dbPool.query("select public.internal_archive_applicant($1, 'manual', $2, 'Test') as outcome", [id, officeUserId])).rows as { outcome: string }[];
  };
  /** Archived applicant whose continuous inactivity is `inactiveDays` days at the evaluation time. */
  async function archivedInactive(id: string, inactiveDays: number) {
    await archive(id);
    await dbPool.query(
      "update public.applicant_archives set inactive_since = now() - ($2::numeric * interval '1 day'), archived_at = now() - (greatest($2::numeric - 5, 0) * interval '1 day') where applicant_id = $1",
      [id, inactiveDays],
    );
  }
  const route = async (ids: string[]) => {
    await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'lifecycle_routing_enabled'");
    return (expectRpcSuccess(await client.rpc("internal_run_applicant_lifecycle_routing", { p_batch_size: 100, p_applicant_ids: ids })) as {
      mode: string; evaluated: number; routed: number; failed: number }[])[0];
  };
  const stage = async (id: string) =>
    (await dbPool.query("select lifecycle_stage from public.applicant_archives where applicant_id = $1", [id])).rows[0]?.lifecycle_stage as Stage | undefined;
  const queue = async (search: string | null = null, branch = "Mannheim") =>
    expectRpcSuccess(await client.rpc("office_get_document_update_queue", { p_office_branch: branch, p_search: search })) as QueueRow[];
  const events_ = async (id: string) =>
    (await dbPool.query("select event_type from public.applicant_archive_events where applicant_id = $1 order by created_at, id", [id])).rows.map((r) => r.event_type as string);
  const events = async (id: string) =>
    (await dbPool.query("select event_type, from_stage, to_stage, trigger_event from public.applicant_archive_events where applicant_id = $1 order by created_at, id", [id])).rows;
  async function activeList(search: string) {
    const rows = expectRpcSuccess(
      await client.rpc("office_list_applicants", { p_office_branch: "Mannheim", p_search: search, p_page: 1, p_page_size: 50 }),
    ) as { items?: { applicant_id: string }[]; applicant_id?: string }[];
    return JSON.stringify(rows);
  }

  // --------------------------------------------------- the arithmetic

  describe("inactivity credit (pure arithmetic, exact timestamps)", () => {
    const table: [number, number, number, string][] = [
      [4, 0, 31, "active"],
      [5, 0, 30, "archive"],
      [6, 1, 29, "archive"],
      [10, 5, 25, "archive"],
      [15, 10, 20, "archive"],
      [20, 15, 15, "archive"],
      [32, 27, 3, "archive"],
      [35, 30, 0, "post_archive"],
      [50, 45, 0, "post_archive"],
    ];
    test.each(table)("%i days of inactivity: credited %i, remaining %i, phase %s", async (days, credited, remaining, phase) => {
      const { rows } = await dbPool.query(
        "select * from public.internal_lifecycle_inactivity('2098-01-01T00:00:00Z'::timestamptz, '2098-01-01T00:00:00Z'::timestamptz + make_interval(hours => $1))",
        [days * 24],
      );
      expect(Number(rows[0].credited_archive_days)).toBe(credited);
      expect(Number(rows[0].remaining_archive_days)).toBe(remaining);
      expect(rows[0].phase).toBe(phase);
    });

    test("thresholds are exact: one minute before 5 and 35 days is still the previous phase", async () => {
      const phase = async (minutes: number) =>
        (await dbPool.query("select phase from public.internal_lifecycle_inactivity('2098-01-01T00:00:00Z', '2098-01-01T00:00:00Z'::timestamptz + make_interval(mins => $1))", [minutes])).rows[0].phase;
      expect(await phase(5 * 1440 - 1)).toBe("active");
      expect(await phase(5 * 1440)).toBe("archive");
      expect(await phase(35 * 1440 - 1)).toBe("archive");
      expect(await phase(35 * 1440)).toBe("post_archive");
    });
  });

  // ------------------------------------------------ automatic archiving

  describe("automatic archiving keeps the historical inactivity", () => {
    async function quietExported(inactiveDays: number): Promise<string> {
      const { applicantId } = await createExportedApplicantForTest(client, tracker, officeUserId, { eu: true });
      await dbPool.query(
        "update public.applicant_zvoove_export_attempts set resolved_at = now() - make_interval(days => $2), created_at = now() - make_interval(days => $2) where applicant_id = $1",
        [applicantId, inactiveDays],
      );
      const c = await dbPool.connect();
      try {
        await c.query("set session_replication_role = replica");
        await c.query("update public.applicant_profiles set updated_at = now() - make_interval(days => $2) where applicant_id = $1", [applicantId, inactiveDays + 1]);
      } finally {
        await c.query("reset session_replication_role").catch(() => undefined);
        c.release();
      }
      await dbPool.query("update public.applicant_documents set uploaded_at = now() - make_interval(days => $2 + 1), verified_at = now() - make_interval(days => $2 + 1) where applicant_id = $1", [applicantId, inactiveDays]);
      // qualifying activity = submission and the applicant's uploads: the last one is `inactiveDays` ago
      // (an hour before the export, otherwise the export would correctly count as stale)
      await dbPool.query("update public.applicants set submitted_at = now() - make_interval(days => $2, hours => 2) where id = $1", [applicantId, inactiveDays]);
      await dbPool.query("update public.applicant_documents set uploaded_at = now() - make_interval(days => $2, hours => 2) where applicant_id = $1", [applicantId, inactiveDays]);
      await dbPool.query("delete from public.applicant_office_activity_events where applicant_id = $1", [applicantId]);
      // automatic archiving only takes Lohn "Erledigt" applicants; the completion is old, the activity clock above decides
      await markLohnCompleted(dbPool, applicantId, { waiveRequirements: false });
      return applicantId;
    }
    const runAuto = async (ids: string[]) => {
      await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'auto_archive_enabled'");
      return (expectRpcSuccess(await client.rpc("internal_run_applicant_auto_archive", { p_batch_size: 100, p_applicant_ids: ids })) as { archived: number }[])[0];
    };

    test("an applicant inactive for 50 days is archived as a Lohn archive: the 30 archive days start at the archive timestamp, then Löschprüfung", async () => {
      const id = await quietExported(50);
      expect((await runAuto([id])).archived).toBe(1);
      const row = (await dbPool.query("select inactive_since, archived_at, lifecycle_stage from public.applicant_archives where applicant_id = $1", [id])).rows[0];
      // 20261206090000: the historical inactivity is no longer credited, inactive_since = archived_at - 5 days
      expect(Math.abs(new Date(row.archived_at).getTime() - new Date(row.inactive_since).getTime() - 5 * DAY)).toBeLessThan(1000);
      expect(row.lifecycle_stage).toBe("archive");
      expect((await route([id])).routed).toBe(0); // no Löschprüfung on day 0 of the archive
      expect(await stage(id)).toBe("archive");
      // 31 days later the archive period (30 days from archived_at) is over
      await dbPool.query("update public.applicant_archives set archived_at = archived_at - interval '31 days', inactive_since = inactive_since - interval '31 days' where applicant_id = $1", [id]);
      expect((await route([id])).routed).toBe(1);
      expect(await stage(id)).toBe("deletion_review");
      expect((await events(id)).map((e) => e.event_type)).toEqual(["archived", "stage_changed"]);
    });

    test("an applicant inactive for 20 days is archived with 0 days credited and 30 remaining (Lohn archive clock)", async () => {
      const id = await quietExported(20);
      expect((await runAuto([id])).archived).toBe(1);
      const state = expectRpcSuccess(await client.rpc("office_get_archive_states", { p_applicant_ids: [id], p_office_branch: "Mannheim" })) as {
        lifecycle_stage: string; credited_archive_days: string; remaining_archive_days: string }[];
      expect(state[0].lifecycle_stage).toBe("archive");
      expect(Math.round(Number(state[0].credited_archive_days))).toBe(0);
      expect(Math.round(Number(state[0].remaining_archive_days))).toBe(30);
      expect((await route([id])).routed).toBe(0); // still inside the archive period
    });

    test("an applicant inactive for 4 days stays in Bewerber:innen", async () => {
      const id = await quietExported(4);
      expect((await runAuto([id])).archived).toBe(0);
    });

    test("a never-exported applicant is never archived automatically, however quiet", async () => {
      const id = await submitted();
      await dbPool.query("update public.applicants set submitted_at = now() - interval '90 days' where id = $1", [id]);
      expect((await runAuto([id])).archived).toBe(0);
      expect(await stage(id)).toBeUndefined();
    });

    test("an in-flight export blocks archiving and routing", async () => {
      const id = await quietExported(50);
      await dbPool.query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status) values ($1, 'p-1', 'pending')", [id]);
      expect((await runAuto([id])).archived).toBe(0);
      expect(await stage(id)).toBeUndefined();
    });
  });

  // ------------------------------------------- routing at 35 days

  describe("routing after 35 days", () => {
    test("below 35 days nothing moves; at 35 days an unresolved issue means Aufbewahrung", async () => {
      const young = await submitted();
      await archivedInactive(young, 34.9);
      const old = await submitted();
      await archivedInactive(old, 35.1);
      expect((await route([young, old])).routed).toBe(1);
      expect(await stage(young)).toBe("archive");
      expect(await stage(old)).toBe("retention");
    });

    test("all issues resolved and no obligation means Löschprüfung; a legal hold means Aufbewahrung", async () => {
      const clean = await submitted();
      await waiveAll(clean);
      await archivedInactive(clean, 40);
      const held = await submitted();
      await waiveAll(held);
      await archivedInactive(held, 40);
      await dbPool.query("insert into public.applicant_retention_holds (applicant_id, reason) values ($1, 'Rechtsstreit')", [held]);
      await route([clean, held]);
      expect(await stage(clean)).toBe("deletion_review");
      expect(await stage(held)).toBe("retention");
    });

    test("resolving the issue later re-routes Aufbewahrung to Löschprüfung; a new obligation moves it back; every move is audited", async () => {
      const id = await submitted();
      await archivedInactive(id, 40);
      await route([id]);
      expect(await stage(id)).toBe("retention");
      await waiveAll(id);
      await route([id]);
      expect(await stage(id)).toBe("deletion_review");
      await dbPool.query("insert into public.applicant_retention_holds (applicant_id, reason) values ($1, 'Neue Pflicht')", [id]);
      await route([id]);
      expect(await stage(id)).toBe("retention");
      const stageEvents = (await events(id)).filter((e) => e.event_type === "stage_changed");
      expect(stageEvents.map((e) => `${e.from_stage}>${e.to_stage}`)).toEqual(["archive>retention", "retention>deletion_review", "deletion_review>retention"]);
      expect(stageEvents.every((e) => e.trigger_event === "lifecycle_routing")).toBe(true);
    });

    test("repeated runs are idempotent and write no duplicate audit events", async () => {
      const id = await submitted();
      await archivedInactive(id, 40);
      expect((await route([id])).routed).toBe(1);
      expect((await route([id])).routed).toBe(0);
      expect((await route([id])).routed).toBe(0);
      expect((await events(id)).filter((e) => e.event_type === "stage_changed")).toHaveLength(1);
    });

    test("concurrent transitions record exactly one move", async () => {
      const id = await submitted();
      await archivedInactive(id, 40);
      const results = await Promise.all(
        Array.from({ length: 6 }, () => dbPool.query("select public.internal_route_applicant_lifecycle($1) as r", [id])),
      );
      const outcomes = results.map((r) => r.rows[0].r as string);
      expect(outcomes.filter((o) => o === "moved")).toHaveLength(1);
      expect((await events(id)).filter((e) => e.event_type === "stage_changed")).toHaveLength(1);
    });

    test("with the flag off the job only evaluates", async () => {
      const id = await submitted();
      await archivedInactive(id, 40);
      const run = expectRpcSuccess(await client.rpc("internal_run_applicant_lifecycle_routing", { p_batch_size: 10, p_applicant_ids: [id] })) as { mode: string; evaluated: number; routed: number }[];
      expect(run[0]).toMatchObject({ mode: "evaluate", evaluated: 1, routed: 0 });
      expect(await stage(id)).toBe("archive");
    });

    test("a Löschprüfung applicant with a new unresolved issue is shown in Aufbewahrung at once, before the job runs", async () => {
      const id = await submitted();
      await waiveAll(id);
      await archivedInactive(id, 40);
      await route([id]);
      await dbPool.query("insert into public.applicant_retention_holds (applicant_id, reason) values ($1, 'Rechtsstreit')", [id]);
      const view = async (v: string) =>
        (expectRpcSuccess(await client.rpc("office_list_archived_applicants", { p_search: null, p_operational_outcome: null, p_page: 1, p_page_size: 100, p_office_branch: "Mannheim", p_view: v })) as {
          items: { applicant_id: string; lifecycle_stage: string }[] }[])[0].items;
      expect((await view("deletion_review")).map((i) => i.applicant_id)).not.toContain(id);
      expect((await view("retention")).find((i) => i.applicant_id === id)?.lifecycle_stage).toBe("retention");
    });
  });

  // ---------------------------------- storage vs issue visibility

  describe("storage location and issue visibility are independent", () => {
    test("a missing document stays in Aktualisierung in Archiv and in Aufbewahrung, and leaves it once resolved", async () => {
      const id = await submitted("Visible", "Archived");
      await archivedInactive(id, 20);
      let row = (await queue()).find((q) => q.applicant_id === id);
      expect(row?.lifecycle_stage).toBe("archive");
      expect(row?.documents.map((d) => d.document_type)).toContain(DOC);
      // not in the active Bewerber:innen list
      expect(await activeList("Archived")).not.toContain(id);

      await dbPool.query("update public.applicant_archives set inactive_since = now() - interval '36 days' where applicant_id = $1", [id]);
      await route([id]);
      row = (await queue()).find((q) => q.applicant_id === id);
      expect(row?.lifecycle_stage).toBe("retention");

      await waiveAll(id);
      expect((await queue()).find((q) => q.applicant_id === id)).toBeUndefined();
      await route([id]);
      expect(await stage(id)).toBe("deletion_review");
    });

    test("opening or reviewing a record never changes its location; Office work does not reactivate, the applicant does", async () => {
      const id = await submitted();
      await archivedInactive(id, 10);
      await dbPool.query(
        `insert into public.applicant_document_reminders (applicant_id, sent_by, reminder_type, status, recipient_email, missing_document_types, source)
         values ($1, $2, 'office_missing_documents_request', 'sent', 'x@example.invalid', array[$3]::text[], 'office')`,
        [id, officeUserId, DOC],
      );
      expect(await stage(id)).toBe("archive");
      await dbPool.query("select public.internal_record_office_activity($1, 'document_uploaded')", [id]);
      expect(await stage(id)).toBeUndefined(); // the applicant answered: genuine reactivation
      expect((await events(id)).map((e) => e.event_type)).toEqual(["archived", "reactivated"]);
    });

    test("the stored inactivity start is not reset by Office-side work after archiving", async () => {
      const id = await submitted();
      await archivedInactive(id, 33);
      const before = (await dbPool.query("select inactive_since from public.applicant_archives where applicant_id = $1", [id])).rows[0].inactive_since;
      await dbPool.query("select public.internal_record_office_activity($1, 'office_document_approved')", [id]);
      const after = (await dbPool.query("select inactive_since from public.applicant_archives where applicant_id = $1", [id])).rows[0].inactive_since;
      expect(after).toEqual(before);
      expect(await stage(id)).toBe("archive");
    });

    test("the queue is branch scoped", async () => {
      const id = await submitted("Branch", "Scoped");
      await archivedInactive(id, 20);
      expect((await queue(null, "Hannover")).some((q) => q.applicant_id === id)).toBe(false);
      expect(otherUserId).toBeTruthy();
    });
  });

  // ----------------------------------------------------- name search

  describe("name search", () => {
    test("Aktualisierung finds archived applicants with unresolved issues by first, last, full, partial name, case, umlauts and whitespace", async () => {
      const marker = `Zq${Date.now().toString(36)}`;
      const id = await submitted(`Jürgen${marker}`, "Müller-Schmidt");
      await archivedInactive(id, 40);
      await route([id]);
      const other = await submitted("Anna", `Other${marker}`);
      const found = async (term: string) => (await queue(term)).map((q) => q.applicant_id);
      for (const term of [`jürgen${marker}`, "MÜLLER", "mueller", "müller-schmidt", `  jürgen${marker}   müller  `, `Müller-Schmidt Jürgen${marker}`, marker.slice(0, 5), "JUERGEN" + marker.toUpperCase()]) {
        expect(await found(term), term).toContain(id);
      }
      expect(await found(`Anna Other${marker}`)).toEqual([other]);
      expect(await found("DoesNotExistAnywhere")).toEqual([]);
      expect((await queue(`${marker}`)).length).toBe(2);
      expect((await queue("   ")).length).toBeGreaterThanOrEqual(2); // blank search = no filter
    });

    test("Exportverlauf and Kommunikationsverlauf search the whole dataset across pages", async () => {
      const marker = `Sx${Date.now().toString(36)}`;
      const ids: string[] = [];
      for (let n = 0; n < 3; n += 1) {
        const id = await submitted(`Tina${marker}`, `Name${n}`);
        ids.push(id);
        await dbPool.query(
          `insert into public.applicant_document_reminders (applicant_id, sent_by, reminder_type, status, recipient_email, missing_document_types, source)
           values ($1, $2, 'office_missing_documents_request', 'sent', 'x@example.invalid', array[$3]::text[], 'office')`,
          [id, officeUserId, DOC],
        );
        await dbPool.query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, created_at) values ($1, 'p-1', 'failed', now())", [id]);
      }
      const reminders = async (page: number, search: string | null, branch = "Mannheim") =>
        (expectRpcSuccess(await client.rpc("office_list_document_reminder_history", { p_page: page, p_page_size: 2, p_office_branch: branch, p_search: search })) as {
          items: { applicant_id: string }[]; total_count: number | string }[])[0];
      const exportsOf = async (page: number, search: string | null) =>
        (expectRpcSuccess(await client.rpc("office_list_export_activity", { p_page: page, p_page_size: 2, p_office_branch: "Mannheim", p_search: search })) as {
          items: { applicant_id: string }[]; total_count: number | string }[])[0];

      const r1 = await reminders(1, `tina${marker}`);
      const r2 = await reminders(2, `tina${marker}`);
      expect(Number(r1.total_count)).toBe(3);
      expect([...r1.items, ...r2.items].map((i) => i.applicant_id).sort()).toEqual([...ids].sort());
      expect(Number((await reminders(1, `Name1`)).total_count)).toBe(1);
      expect(Number((await reminders(1, `tina${marker}`, "Hannover")).total_count)).toBe(0);

      const e1 = await exportsOf(1, `tina${marker}`);
      const e2 = await exportsOf(2, `tina${marker}`);
      expect(Number(e1.total_count)).toBe(3);
      expect(new Set([...e1.items, ...e2.items].map((i) => i.applicant_id)).size).toBe(3);
      expect(Number((await exportsOf(1, "kein-treffer-xyz")).total_count)).toBe(0);
    });
  });

  // ------------------------------------------ reconciliation of Gate B

  describe("reconciliation of applicants archived before this change", () => {
    test("credits the earlier inactivity once, creates no second archive row, keeps the audit history, and is idempotent", async () => {
      const id = await submitted();
      await archive(id);
      // Gate B row: archived 2 days ago, no inactivity start stored; last activity (export) 30 days ago.
      await dbPool.query("update public.applicant_archives set inactive_since = null, archived_at = now() - interval '2 days' where applicant_id = $1", [id]);
      await dbPool.query("update public.applicants set submitted_at = now() - interval '30 days' where id = $1", [id]);

      const dry = (await dbPool.query("select * from public.internal_reconcile_applicant_lifecycle(true, array[$1]::uuid[])", [id])).rows;
      expect(dry).toHaveLength(1);
      expect(dry[0].outcome).toBe("would_credit");
      expect((await dbPool.query("select inactive_since from public.applicant_archives where applicant_id = $1", [id])).rows[0].inactive_since).toBeNull(); // dry run writes nothing

      const first = (await dbPool.query("select * from public.internal_reconcile_applicant_lifecycle(false, array[$1]::uuid[])", [id])).rows;
      expect(first[0].outcome).toBe("credited");
      const second = (await dbPool.query("select * from public.internal_reconcile_applicant_lifecycle(false, array[$1]::uuid[])", [id])).rows;
      expect(second).toHaveLength(0);
      const rows = (await dbPool.query("select inactive_since, archived_at from public.applicant_archives where applicant_id = $1", [id])).rows;
      expect(rows).toHaveLength(1);
      expect(Date.now() - new Date(rows[0].inactive_since).getTime()).toBeGreaterThan(29 * DAY);
      expect((await events(id)).map((e) => e.event_type)).toEqual(["archived", "inactivity_credited"]);
      // 30 days of inactivity are at least 30 of the 35: 5 left in Archiv
      const state = (await dbPool.query("select remaining_archive_days from public.office_get_archive_states(array[$1]::uuid[], 'Mannheim')", [id])).rows[0];
      expect(Math.round(Number(state.remaining_archive_days))).toBe(5);
    });

    test("an applicant inactive for 50 days at reconciliation goes straight to its destination, no new 30 days", async () => {
      const id = await submitted();
      await waiveAll(id);
      await archive(id);
      await dbPool.query("update public.applicant_archives set inactive_since = null, archived_at = now() - interval '1 day' where applicant_id = $1", [id]);
      await dbPool.query("update public.applicants set submitted_at = now() - interval '50 days' where id = $1", [id]);
      await dbPool.query("select * from public.internal_reconcile_applicant_lifecycle(false, array[$1]::uuid[])", [id]);
      await route([id]);
      expect(await stage(id)).toBe("deletion_review");
    });

    test("the preview is read-only and reports the projected distribution", async () => {
      const id = await submitted();
      await archivedInactive(id, 40);
      const snap = async () => (await dbPool.query("select (select count(*) from public.applicant_archives) a, (select count(*) from public.applicant_archive_events) e")).rows[0];
      const before = await snap();
      const preview = expectRpcSuccess(await client.rpc("internal_lifecycle_v2_preview", { p_applicant_ids: [id] })) as {
        projected: Record<Stage | "active", number>; currently_archived: number; with_open_office_work: number };
      expect(preview.projected.retention).toBe(1);
      expect(preview.currently_archived).toBe(1);
      expect(preview.with_open_office_work).toBe(1);
      expect(await snap()).toEqual(before);
    });
  });

  // ----------------------------------------------- activity-clock rules

  describe("qualifying activity (the one inactivity clock)", () => {
    const qualifying = async (id: string) =>
      new Date((await dbPool.query("select public.internal_applicant_qualifying_activity($1) t", [id])).rows[0].t as Date).getTime();

    async function quiet(): Promise<string> {
      const id = await submitted();
      await dbPool.query("update public.applicants set submitted_at = now() - interval '40 days' where id = $1", [id]);
      // Lohn completed it long ago (requirements waived before that), so only the qualifying-activity clock decides
      await markLohnCompleted(dbPool, id);
      return id;
    }

    test("routine Office-side processing never restarts the clock, before or after archiving", async () => {
      const id = await quiet();
      const base = await qualifying(id);
      const officeEvents = ["office_document_approved", "office_document_rejected", "office_document_requested", "lohn_document_approved", "lohn_document_rejected", "office_data_correction"];
      for (const type of officeEvents) await dbPool.query("select public.internal_record_office_activity($1, $2)", [id, type]);
      await dbPool.query(
        `insert into public.applicant_document_reminders (applicant_id, sent_by, reminder_type, status, recipient_email, missing_document_types, source)
         values ($1, $2, 'office_missing_documents_request', 'sent', 'x@example.invalid', array[$3]::text[], 'office')`,
        [id, officeUserId, DOC],
      );
      await dbPool.query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, resolved_at, created_at) values ($1, 'p-1', 'success', now(), now())", [id]);
      expect(await qualifying(id)).toBe(base);
      // after archiving: the qualifying activity is still the same value; a Lohn archive (20261206090000) starts its
      // 30 archive days at the archive timestamp (inactive_since = archived_at - 5 days), not at the old activity
      await archive(id);
      const row = (await dbPool.query("select inactive_since, archived_at from public.applicant_archives where applicant_id = $1", [id])).rows[0];
      const stored = row.inactive_since as Date;
      expect(Math.abs(stored.getTime() - (new Date(row.archived_at).getTime() - 5 * DAY))).toBeLessThan(1000);
      expect(await qualifying(id)).toBe(base);
      await dbPool.query("select public.internal_record_office_activity($1, 'office_document_approved')", [id]);
      expect((await dbPool.query("select inactive_since from public.applicant_archives where applicant_id = $1", [id])).rows[0].inactive_since).toEqual(stored);
    });

    test("an applicant's upload or answer, and an explicit Office restore, do restart it", async () => {
      const id = await quiet();
      const base = await qualifying(id);
      await dbPool.query("select public.internal_record_office_activity($1, 'applicant_data_correction')", [id]);
      const afterAnswer = await qualifying(id);
      expect(afterAnswer).toBeGreaterThan(base);

      await archive(id);
      expectRpcSuccess(await client.rpc("office_restore_applicant", { p_applicant_id: id, p_office_user_id: officeUserId, p_office_branch: "Mannheim" }));
      expect(await qualifying(id)).toBeGreaterThanOrEqual(afterAnswer);
      const events = await events_(id);
      expect(events).toContain("restored");
    });

    test("a genuine applicant reactivation of an archived applicant ends the archive period and restarts the clock", async () => {
      const id = await quiet();
      await archivedInactive(id, 20);
      await dbPool.query("select public.internal_record_office_activity($1, 'document_uploaded')", [id]);
      expect(await stage(id)).toBeUndefined();
      expect(Date.now() - (await qualifying(id))).toBeLessThan(60_000);
    });

    test("a re-export does not make an applicant due later: the same applicant stays due after another export", async () => {
      const id = await quiet();
      const dueNow = async () =>
        ((await dbPool.query("select count(*)::int n from public.internal_applicants_due_for_auto_archive(now(), 5, array[$1]::uuid[])", [id])).rows[0].n as number) === 1;
      await dbPool.query(
        "insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, scope, resolved_resource_type, resolved_zvoove_resource_id, resolved_at, created_at) values ($1, 'p-1', 'success', 'full', 'candidate', 'z-1', now(), now())",
        [id],
      );
      expect(await dueNow()).toBe(true); // 40 quiet days, a current export: due although the export is a minute old
    });
  });

  // ------------------------------------- deployment before the flag

  describe("migration safety: deployed with lifecycle_routing_enabled = false", () => {
    test("the previous application's RPC calls keep working (migration first, then the new build)", async () => {
      expectRpcSuccess(await client.rpc("office_get_document_update_queue", { p_office_branch: "Mannheim" }));
      expectRpcSuccess(await client.rpc("office_list_export_activity", { p_page: 1, p_page_size: 25, p_office_branch: "Mannheim" }));
      expectRpcSuccess(await client.rpc("office_list_document_reminder_history", { p_page: 1, p_page_size: 25, p_office_branch: "Mannheim" }));
      expectRpcSuccess(await client.rpc("office_get_archive_overview", { p_office_branch: "Mannheim" }));
      expectRpcSuccess(await client.rpc("office_list_archived_applicants", { p_search: null, p_operational_outcome: null, p_page: 1, p_page_size: 25, p_office_branch: "Mannheim" }));
      expectRpcSuccess(await client.rpc("office_get_archive_states", { p_applicant_ids: [], p_office_branch: "Mannheim" }));
      const run = expectRpcSuccess(await client.rpc("internal_run_applicant_auto_archive", { p_batch_size: 1, p_applicant_ids: [] })) as { mode: string }[];
      expect(run[0].mode).toBeDefined();
    });

    test("a Gate B archive row (no stored inactivity start) stays exactly where it is while routing is off, however old", async () => {
      const id = await submitted();
      await waiveAll(id);
      await archive(id);
      await dbPool.query("update public.applicant_archives set inactive_since = null, archived_at = now() - interval '90 days' where applicant_id = $1", [id]);
      const run = expectRpcSuccess(await client.rpc("internal_run_applicant_lifecycle_routing", { p_batch_size: 100, p_applicant_ids: [id] })) as { mode: string; routed: number }[];
      expect(run[0]).toMatchObject({ mode: "evaluate", routed: 0 });
      expect(await stage(id)).toBe("archive");
      const list = (expectRpcSuccess(await client.rpc("office_list_archived_applicants", { p_search: null, p_operational_outcome: null, p_page: 1, p_page_size: 100, p_office_branch: "Mannheim", p_view: "archive" })) as {
        items: { applicant_id: string }[] }[])[0].items;
      expect(list.map((i) => i.applicant_id)).toContain(id);
      // no audit event, no hold, no review was written
      expect((await events(id)).filter((e) => e.event_type !== "archived")).toEqual([]);
    });

    test("the migration changes no flag: routing, retention handoff and deletion are off, auto archive keeps its value", async () => {
      const rows = (await dbPool.query("select key, value from public.applicant_lifecycle_settings where key in ('lifecycle_routing_enabled','retention_handoff_enabled','retention_deletion_enabled') order by key")).rows;
      expect(rows).toEqual([
        { key: "lifecycle_routing_enabled", value: "false" },
        { key: "retention_deletion_enabled", value: "false" },
        { key: "retention_handoff_enabled", value: "false" },
      ]);
    });

    test("with routing off the archive job still archives exactly as before and writes no stage event", async () => {
      const { applicantId } = await createExportedApplicantForTest(client, tracker, officeUserId, { eu: true });
      await dbPool.query("update public.applicants set submitted_at = now() - interval '40 days' where id = $1", [applicantId]);
      await dbPool.query("update public.applicant_documents set uploaded_at = now() - interval '40 days', verified_at = now() - interval '40 days' where applicant_id = $1", [applicantId]);
      await dbPool.query("update public.applicant_zvoove_export_attempts set resolved_at = now() - interval '39 days', created_at = now() - interval '39 days' where applicant_id = $1", [applicantId]);
      await dbPool.query("delete from public.applicant_office_activity_events where applicant_id = $1", [applicantId]); // fixture uploads were recorded just now
      const c = await dbPool.connect();
      try {
        await c.query("set session_replication_role = replica");
        await c.query("update public.applicant_profiles set updated_at = now() - interval '41 days' where applicant_id = $1", [applicantId]);
      } finally {
        await c.query("reset session_replication_role").catch(() => undefined);
        c.release();
      }
      await markLohnCompleted(dbPool, applicantId, { waiveRequirements: false });
      await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'auto_archive_enabled'");
      const run = (expectRpcSuccess(await client.rpc("internal_run_applicant_auto_archive", { p_batch_size: 100, p_applicant_ids: [applicantId] })) as { archived: number }[])[0];
      expect(run.archived).toBe(1);
      expect(await stage(applicantId)).toBe("archive");
      expect((await events(applicantId)).map((e) => e.event_type)).toEqual(["archived"]);
    });
  });

  // -------------------------------------------- security, no deletion

  describe("authorization and disabled deletion", () => {
    test("lifecycle internals are not reachable by anon or authenticated; reconciliation by nobody but the owner", async () => {
      const { rows } = await dbPool.query(
        `select p.proname,
                has_function_privilege('anon', p.oid, 'execute') a, has_function_privilege('authenticated', p.oid, 'execute') u,
                has_function_privilege('service_role', p.oid, 'execute') s
         from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in (
           'internal_run_applicant_lifecycle_routing', 'internal_route_applicant_lifecycle', 'internal_applicant_lifecycle_destination',
           'internal_reconcile_applicant_lifecycle', 'internal_lifecycle_v2_preview', 'internal_archive_applicant', 'internal_name_search_match')`,
      );
      expect(rows.length).toBe(7);
      for (const r of rows) expect({ fn: r.proname, anon: r.a, authenticated: r.u }).toEqual({ fn: r.proname, anon: false, authenticated: false });
      expect(rows.find((r) => r.proname === "internal_reconcile_applicant_lifecycle")!.s).toBe(false);
      expect(rows.find((r) => r.proname === "internal_run_applicant_lifecycle_routing")!.s).toBe(true);
    });

    test("deletion stays disabled: no function deletes an applicant, the flag is off, and the gate refuses even in Löschprüfung", async () => {
      const id = await submitted();
      await waiveAll(id);
      await archivedInactive(id, 60);
      await route([id]);
      expect(await stage(id)).toBe("deletion_review");
      const gate = async () => (expectRpcSuccess(await client.rpc("internal_retention_deletion_gate", { p_applicant_id: id })) as { permitted: boolean; reason: string }[])[0];
      expect(await gate()).toEqual({ permitted: false, reason: "deletion_not_authorized" });
      const flag = await dbPool.query("select value from public.applicant_lifecycle_settings where key = 'retention_deletion_enabled'");
      expect(flag.rows).toEqual([{ value: "false" }]);
      const writers = await dbPool.query(
        `select proname from pg_proc where pronamespace = 'public'::regnamespace
           and (proname like '%lifecycle%' or proname like '%archiv%' or proname like '%retention%' or proname like '%reconcile%')
           and (prosrc ~* 'delete\\s+from\\s+public\\.applicants' or prosrc ~* 'truncate' or prosrc ~* 'delete\\s+from\\s+storage' or prosrc ~* 'drop\\s+table')`,
      );
      expect(writers.rows).toEqual([]);
      const routing = await dbPool.query("select count(*)::int n from pg_proc where pronamespace = 'public'::regnamespace and proname ~* '^(office|internal)_(delete|purge|erase)_applicant'");
      expect(routing.rows[0].n).toBe(0);
    });
  });
});
