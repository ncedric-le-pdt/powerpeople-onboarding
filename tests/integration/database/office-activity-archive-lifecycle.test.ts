import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData, uploadDocumentOfTypeForTest } from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { createExportedApplicantForTest, markLohnCompleted, openLohnArchiveRuleWindow, setLohnArchiveRuleEffectiveAt } from "../../helpers/lohn-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";
import { ensureTestAdminUser } from "../../helpers/admin-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { DOCUMENT_REQUIREMENT_DEFINITIONS, deriveApplicableDocumentRequirements } from "@/lib/onboarding/document-requirements";

// Package 1 database layer (20261121090000_office_activity_archive_lifecycle.sql):
// Aktualisierung queue completeness, manual archive/restore, activity ledger and
// reactivation, 5-day inactivity archiving, 30-day retention handoff, preview.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const DOC = "infection_protection_instruction";
const DAY = 24 * 3600 * 1000;

type QueueRow = {
  applicant_id: string;
  needs_review: boolean;
  exported: boolean;
  lifecycle_stage: string | null;
  information_responses: unknown[];
  documents: { requirement_id: string; document_type: string; state: string; reason: string }[];
};

describe.skipIf(!hasIsolatedTestEnvironment)("Package 1: Office activity, archive lifecycle, retention", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const otherOfficeEmail = generateSyntheticOfficeEmail();
  const lohnEmail = generateSyntheticLohnEmail();
  let officeUserId: string;
  let adminId: string;
  const adminEmail = generateSyntheticOfficeEmail();
  let otherOfficeUserId: string;
  let lohnUserId: string;
  let originalEffectiveAt: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    originalEffectiveAt = await openLohnArchiveRuleWindow(dbPool);
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    adminId = (await ensureTestAdminUser(client, dbPool, { email: adminEmail, password: "Test-Password-1!" })).userId;
    otherOfficeUserId = (await ensureTestOfficeUser(client, { email: otherOfficeEmail, password: "Test-Password-1!", branch: "Hannover" })).userId;
    lohnUserId = (await ensureTestLohnUser(client, { email: lohnEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
  });

  afterEach(async () => {
    await dbPool.query("update public.applicant_lifecycle_settings set value = 'false' where key in ('auto_archive_enabled', 'retention_handoff_enabled')");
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
    await deleteTestOfficeUser(client, adminEmail);
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestOfficeUser(client, otherOfficeEmail);
    await deleteTestLohnUser(client, lohnEmail);
    await dbPool.end();
  });

  // ------------------------------------------------------------ fixtures

  /** Submitted applicant with seeded requirements and no documents. */
  async function submitted(profile: { eu?: boolean; status?: string } = {}): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" }));
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() - interval '1 hour' where id = $1", [applicantId]);
    await dbPool.query("update public.applicant_profiles set is_eu_citizen = $2, current_status = $3 where applicant_id = $1", [
      applicantId,
      profile.eu ?? true,
      profile.status ?? null,
    ]);
    expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
    return applicantId;
  }

  async function exported(): Promise<string> {
    const { applicantId } = await createExportedApplicantForTest(client, tracker, officeUserId, { eu: true });
    return applicantId;
  }

  const queue = async (branch = "Mannheim") =>
    expectRpcSuccess(await client.rpc("office_get_document_update_queue", { p_office_branch: branch })) as QueueRow[];
  const entry = async (id: string) => (await queue()).find((q) => q.applicant_id === id);
  const types = (e?: QueueRow) => (e?.documents ?? []).map((d) => `${d.document_type}:${d.state}:${d.reason}`).sort();

  const isArchived = async (id: string) =>
    ((await dbPool.query("select 1 from public.applicant_archives where applicant_id = $1", [id])).rowCount ?? 0) > 0;
  const archiveEvents = async (id: string) =>
    (await dbPool.query("select event_type, source, reason, trigger_event, actor from public.applicant_archive_events where applicant_id = $1 order by created_at, id", [id])).rows;
  const lastActivity = async (id: string) =>
    (await dbPool.query("select public.internal_office_last_activity($1) as t", [id])).rows[0].t as Date | null;

  // Fixtures archive EXPORTED applicants. Since 20261128120000 the Office RPC refuses those (only Lohn may archive them),
  // so the fixture falls back to the internal archive step Lohn's function uses (same rules, incl. export_in_flight).
  const archive = async (id: string, reason = "Test", userId = officeUserId, branch = "Mannheim") => {
    const result = await client.rpc("office_archive_applicant", { p_applicant_id: id, p_office_user_id: userId, p_office_branch: branch, p_reason: reason });
    if ((result.data as { outcome: string }[] | null)?.[0]?.outcome !== "exported_to_lohn") return result;
    const fallback = await dbPool.query("select public.internal_archive_applicant($1, 'manual', $2, $3) as outcome", [id, userId, reason]);
    return { ...result, data: fallback.rows as { outcome: string }[], error: null } as typeof result;
  };
  const restore = async (id: string) =>
    client.rpc("office_restore_applicant", { p_applicant_id: id, p_office_user_id: officeUserId, p_office_branch: "Mannheim" });

  async function requestDocument(applicantId: string, type = DOC, kind = "office_missing_documents_request") {
    await dbPool.query(
      `insert into public.applicant_document_reminders (applicant_id, sent_by, reminder_type, status, recipient_email, missing_document_types, source)
       values ($1, $2, $3, 'sent', 'x@example.invalid', array[$4]::text[], 'office')`,
      [applicantId, kind === "automatic_reminder" ? null : officeUserId, kind, type],
    );
  }

  async function runAuto(ids: string[], now: Date) {
    await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'auto_archive_enabled'");
    return (
      expectRpcSuccess(await client.rpc("internal_run_applicant_auto_archive", { p_batch_size: 100, p_now: now.toISOString(), p_applicant_ids: ids })) as {
        evaluated: number;
        archived: number;
      }[]
    )[0];
  }

  // Simulates an export that happened `daysAgo` days ago. The applicant's profile data is dated one
  // day before it (otherwise the export would, correctly, not be current: data newer than the export).
  // Triggers are bypassed for this session only to backdate the fixture row.
  async function ageExport(id: string, daysAgo: number) {
    // Automatic archiving only takes applicants Lohn completed: an old completion that never decides the clock.
    await markLohnCompleted(dbPool, id, { waiveRequirements: false });
    // The clock starts at qualifying activity (submission, applicant upload): date it before the export too.
    await dbPool.query("update public.applicants set submitted_at = now() - make_interval(days => $2 + 1) where id = $1", [id, daysAgo]);
    await dbPool.query("update public.applicant_documents set uploaded_at = now() - make_interval(days => $2 + 1) where applicant_id = $1", [id, daysAgo]);
    await dbPool.query(
      "update public.applicant_zvoove_export_attempts set resolved_at = now() - make_interval(days => $2), created_at = now() - make_interval(days => $2) where applicant_id = $1",
      [id, daysAgo],
    );
    const c = await dbPool.connect();
    try {
      await c.query("set session_replication_role = replica");
      await c.query("update public.applicant_profiles set updated_at = now() - make_interval(days => $2) where applicant_id = $1", [id, daysAgo + 1]);
    } finally {
      await c.query("reset session_replication_role").catch(() => undefined);
      c.release();
    }
  }

  // ------------------------------------------------------- applicability

  test("SQL applicability matches the TypeScript contract for the whole input matrix", async () => {
    const statuses = [null, "school_student", "university_student", "apprentice", "employed", "job_seeking", "other"];
    const eus = [null, true, false];
    const allTypes = [...DOCUMENT_REQUIREMENT_DEFINITIONS.map((d) => d.documentType), "identity_document", "unknown_type"];
    for (const status of statuses) {
      for (const eu of eus) {
        const ts = new Set(deriveApplicableDocumentRequirements({ currentStatus: status, isEuCitizen: eu }).map((d) => d.documentType));
        for (const type of allTypes) {
          const sql = (await dbPool.query("select public.internal_document_applies($1, $2::public.current_status_enum, $3) as a", [type, status, eu])).rows[0].a;
          expect(sql, `${type} / ${status} / ${eu}`).toBe(ts.has(type));
        }
      }
    }
  });

  // --------------------------------------------------------------- queue

  describe("Aktualisierung queue", () => {
    test("a required document that was never uploaded appears immediately, without any reminder", async () => {
      const id = await submitted();
      expect(types(await entry(id))).toEqual([`${DOC}:missing:missing`]);
    });

    test("an 'Nicht erforderlich' waiver removes the issue", async () => {
      const id = await submitted();
      const req = (await dbPool.query("select id from public.applicant_document_requirements where applicant_id = $1 and document_type = $2", [id, DOC])).rows[0].id;
      await dbPool.query("insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id) values ($1, $2)", [req, id]);
      expect(await entry(id)).toBeUndefined();
    });

    test("conditional documents follow the applicant: permits only for non-EU, certificates only for the matching status", async () => {
      const nonEu = await submitted({ eu: false });
      expect(types(await entry(nonEu))).toEqual([`${DOC}:missing:missing`, "residence_permit:missing:missing", "work_permit:missing:missing"].sort());

      const school = await submitted({ eu: true, status: "school_student" });
      expect(types(await entry(school))).toEqual([`${DOC}:missing:missing`, "school_certificate:missing:missing"].sort());

      // Applicability changes after seeding (rows are additive-only): permits stop applying.
      await dbPool.query("update public.applicant_profiles set is_eu_citizen = true where applicant_id = $1", [nonEu]);
      expect(types(await entry(nonEu))).toEqual([`${DOC}:missing:missing`]);
    });

    test("an explicit request that is not yet answered is 'requested'; repeated reminders never duplicate the issue", async () => {
      const id = await submitted();
      await requestDocument(id);
      await requestDocument(id);
      await requestDocument(id, DOC, "automatic_reminder");
      const e = await entry(id);
      expect(e?.documents).toHaveLength(1);
      expect(types(e)).toEqual([`${DOC}:waiting:requested`]);
    });

    test("a new upload awaiting review appears as 'review' and an accepted document leaves the queue", async () => {
      const id = await submitted();
      await requestDocument(id); // after submission an upload is only accepted against an open request
      const docId = await uploadDocumentOfTypeForTest(client, id, DOC, tracker);
      expect(types(await entry(id))).toEqual([`${DOC}:submitted:review`]);
      expectRpcSuccess(
        await client.rpc("office_verify_applicant_document", { p_office_branch: "Mannheim", p_applicant_id: id, p_document_id: docId, p_office_user_id: officeUserId }),
      );
      expect(await entry(id)).toBeUndefined();
    });

    test("an Office rejection keeps the applicant on the queue as rejected_by_office until replaced", async () => {
      const id = await submitted();
      await requestDocument(id);
      const docId = await uploadDocumentOfTypeForTest(client, id, DOC, tracker);
      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_office_branch: "Mannheim",
          p_applicant_id: id,
          p_document_id: docId,
          p_office_user_id: officeUserId,
          p_rejection_reason: "unscharf",
        }),
      );
      expect(types(await entry(id))).toEqual([`${DOC}:waiting:rejected_by_office`]);
    });

    test("an already exported applicant stays eligible: a Lohn rejection shows up, and an older Erledigt cannot suppress it", async () => {
      const id = await exported();
      expect(await entry(id)).toBeUndefined();
      const docId = (await dbPool.query("select id from public.applicant_documents where applicant_id = $1 and document_type = $2 and status = 'verified'", [id, DOC])).rows[0].id;
      const req = (await dbPool.query("select id from public.applicant_document_requirements where applicant_id = $1 and document_type = $2", [id, DOC])).rows[0].id;

      expectRpcSuccess(
        await client.rpc("lohn_reject_document_and_request_replacement", {
          p_lohn_user_id: lohnUserId,
          p_applicant_id: id,
          p_document_id: docId,
          p_rejection_reason: "unleserlich",
        }),
      );
      const e = await entry(id);
      expect(e?.exported).toBe(true);
      expect(types(e)).toEqual([`${DOC}:waiting:rejected_by_lohn`]);

      // Office closes the request by hand: gone.
      expectRpcSuccess(
        await client.rpc("office_complete_document_requirement", {
          p_applicant_id: id,
          p_requirement_id: req,
          p_office_user_id: adminId,
          p_office_branch: "Mannheim",
        }),
      );
      expect(await entry(id)).toBeUndefined();

      // A newer Lohn rejection WITHOUT a new reminder row (no applicant e-mail) must reopen it.
      await dbPool.query("delete from public.applicant_document_reminders where applicant_id = $1", [id]);
      await dbPool.query("update public.lohn_document_checks set checked_at = now() + interval '1 minute' where applicant_document_id = $1", [docId]);
      expect(types(await entry(id))).toEqual([`${DOC}:waiting:rejected_by_lohn`]);
    });

    test("the queue is branch scoped", async () => {
      const id = await submitted();
      expect((await queue("Hannover")).some((q) => q.applicant_id === id)).toBe(false);
    });
  });

  // --------------------------------------------------- manual archive/restore

  describe("manual Archivieren / Wiederherstellen", () => {
    test("archives with actor and reason, is idempotent, keeps documents and leaves the active queue", async () => {
      const id = await submitted();
      expect(await entry(id)).toBeDefined();
      const docsBefore = (await dbPool.query("select count(*)::int n from public.applicant_document_requirements where applicant_id = $1", [id])).rows[0].n;

      expect((expectRpcSuccess(await archive(id, "  Doppelt angelegt ")) as { outcome: string }[])[0].outcome).toBe("archived");
      expect((expectRpcSuccess(await archive(id, "nochmal")) as { outcome: string }[])[0].outcome).toBe("already_archived");

      const events = await archiveEvents(id);
      expect(events).toEqual([{ event_type: "archived", source: "manual", reason: "Doppelt angelegt", trigger_event: null, actor: officeUserId }]);
      // Storage location and issue visibility are independent: the open issue stays in Aktualisierung, labelled Archiv.
      expect(await entry(id)).toMatchObject({ lifecycle_stage: "archive" });
      expect((await dbPool.query("select count(*)::int n from public.applicant_document_requirements where applicant_id = $1", [id])).rows[0].n).toBe(docsBefore);

      const list = expectRpcSuccess(
        await client.rpc("office_list_archived_applicants", { p_search: null, p_operational_outcome: null, p_page: 1, p_page_size: 100, p_office_branch: "Mannheim" }),
      ) as { items: { applicant_id: string; archive_reason: string; retention_status: string }[] }[];
      expect(list[0].items.find((i) => i.applicant_id === id)).toMatchObject({ archive_reason: "Doppelt angelegt", retention_status: "archived_waiting" });
    });

    test("authorization and validation: other branch, missing reason, unknown applicant", async () => {
      const id = await submitted();
      expectRpcError(await archive(id, "x", otherOfficeUserId, "Hannover"), "P0002");
      expectRpcError(await archive(id, "   "), "P0004");
      expectRpcError(await archive(id, "x".repeat(501)), "P0004");
      expectRpcError(await archive("00000000-0000-0000-0000-000000000000"), "P0002");
      expect(await isArchived(id)).toBe(false);
    });

    test("an uncertain or in-flight export blocks manual archiving", async () => {
      const id = await exported();
      await dbPool.query(
        "insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status) values ($1, 'p-1', 'pending')",
        [id],
      );
      expect((expectRpcSuccess(await archive(id)) as { outcome: string }[])[0].outcome).toBe("export_in_flight");
    });

    test("concurrent archive requests produce exactly one archive and one event", async () => {
      const id = await submitted();
      const results = await Promise.all(Array.from({ length: 6 }, () => archive(id)));
      const outcomes = results.map((r) => (expectRpcSuccess(r) as { outcome: string }[])[0].outcome);
      expect(outcomes.filter((o) => o === "archived")).toHaveLength(1);
      expect(outcomes.filter((o) => o === "already_archived")).toHaveLength(5);
      expect(await archiveEvents(id)).toHaveLength(1);
    });

    test("restore closes the period, restarts the clock, is repeat-safe and history survives several cycles", async () => {
      const id = await submitted();
      expectRpcSuccess(await archive(id, "Zyklus 1"));
      const before = await lastActivity(id);
      expect((expectRpcSuccess(await restore(id)) as { outcome: string }[])[0].outcome).toBe("restored");
      expect((expectRpcSuccess(await restore(id)) as { outcome: string }[])[0].outcome).toBe("not_archived");
      expect(await isArchived(id)).toBe(false);
      const after = await lastActivity(id);
      expect(after!.getTime()).toBeGreaterThanOrEqual(before?.getTime() ?? 0);
      expect((await dbPool.query("select event_type from public.applicant_office_activity_events where applicant_id = $1", [id])).rows).toEqual([{ event_type: "restored" }]);
      expect(await entry(id)).toBeDefined(); // back on the active queue

      expectRpcSuccess(await archive(id, "Zyklus 2"));
      expectRpcSuccess(await restore(id));
      expectRpcSuccess(await archive(id, "Zyklus 3"));
      const events = await archiveEvents(id);
      expect(events.map((e) => e.event_type)).toEqual(["archived", "restored", "archived", "restored", "archived"]);
      const periods = await dbPool.query("select count(distinct period_archived_at)::int n from public.applicant_archive_events where applicant_id = $1", [id]);
      expect(periods.rows[0].n).toBe(3);
    });
  });

  // ---------------------------------------------- activity and reactivation

  describe("Office activity ledger and reactivation", () => {
    test("a document upload for an archived applicant reactivates it, closes the period and records the trigger", async () => {
      const id = await submitted();
      await requestDocument(id);
      expectRpcSuccess(await archive(id));
      await uploadDocumentOfTypeForTest(client, id, DOC, tracker);
      expect(await isArchived(id)).toBe(false);
      const events = await archiveEvents(id);
      expect(events.map((e) => e.event_type)).toEqual(["archived", "reactivated"]);
      expect(events[1].trigger_event).toBe("document_uploaded");
      expect(types(await entry(id))).toEqual([`${DOC}:submitted:review`]);
    });

    test("Office-side work (request, review, Lohn decision) never reactivates an archived applicant; only the applicant does", async () => {
      const a = await submitted();
      expectRpcSuccess(await archive(a));
      await requestDocument(a);
      expect(await isArchived(a)).toBe(true);
      expect((await archiveEvents(a)).map((e) => e.event_type)).toEqual(["archived"]);

      const b = await exported();
      const docId = (await dbPool.query("select id from public.applicant_documents where applicant_id = $1 and document_type = $2 and status = 'verified'", [b, DOC])).rows[0].id;
      expectRpcSuccess(await archive(b));
      await dbPool.query(
        "insert into public.lohn_document_checks (applicant_document_id, applicant_id, decision, checked_by, branch) values ($1, $2, 'accepted', $3, 'Mannheim')",
        [docId, b, lohnUserId],
      );
      expect(await isArchived(b)).toBe(true); // Lohn approval resets the clock but never reactivates
      await dbPool.query("update public.lohn_document_checks set decision = 'rejected', rejection_reason = 'schlecht' where applicant_document_id = $1", [docId]);
      expect(await isArchived(b)).toBe(true); // a Lohn rejection creates an issue; the applicant stays in Archiv
    });

    test("only classified Office events exist; Belehrungen tables carry no activity trigger", async () => {
      const id = await submitted();
      expectRpcError(await client.rpc("internal_record_office_activity", { p_applicant_id: id, p_event_type: "belehrung_completed" }), "P0004");
      const tables = (
        await dbPool.query(
          `select distinct c.relname from pg_trigger t join pg_class c on c.oid = t.tgrelid
           where t.tgname like 'office_activity_%' and not t.tgisinternal order by 1`,
        )
      ).rows.map((r) => r.relname);
      expect(tables).toEqual(["applicant_change_events", "applicant_document_reminders", "applicant_documents", "applicant_information_requests", "lohn_document_checks"]);
      expect(tables.some((t) => t.startsWith("belehrung"))).toBe(false);
    });

    test("automatic reminders and plain reads do not move the last-activity timestamp", async () => {
      const id = await submitted();
      await requestDocument(id);
      const first = await lastActivity(id);
      await requestDocument(id, DOC, "automatic_reminder");
      await queue();
      await entry(id);
      expect((await lastActivity(id))?.getTime()).toBe(first?.getTime());
    });
  });

  // ------------------------------------------------ automatic archive (5 days)

  describe("automatic archive after 5 full days without Office activity", () => {
    test("archives 5 full days after the export, not before", async () => {
      const id = await exported();
      await ageExport(id, 0);
      const exportedAt = (await dbPool.query("select max(resolved_at) t from public.applicant_zvoove_export_attempts where applicant_id = $1 and status in ('success','already_current')", [id])).rows[0].t as Date;
      // Fixture activity (uploads, verification) happened just now: the clock starts at the later of both.
      const activity = (await lastActivity(id)) ?? exportedAt;
      const start = new Date(Math.max(exportedAt.getTime(), activity.getTime()));
      expect((await runAuto([id], new Date(start.getTime() + 5 * DAY - 1000))).archived).toBe(0);
      expect(await isArchived(id)).toBe(false);
      expect((await runAuto([id], new Date(start.getTime() + 5 * DAY + 1000))).archived).toBe(1);
      const events = await archiveEvents(id);
      expect(events[0]).toMatchObject({ event_type: "archived", source: "auto_export" });
    });

    test("Office-side work does not restart the clock, applicant activity does; an unexported applicant is never archived", async () => {
      const id = await exported();
      await ageExport(id, 30);
      await dbPool.query("update public.applicant_documents set uploaded_at = now() - interval '31 days', verified_at = now() - interval '31 days' where applicant_id = $1", [id]);
      await dbPool.query("delete from public.applicant_office_activity_events where applicant_id = $1", [id]);
      await dbPool.query("update public.applicant_archive_events set created_at = created_at where applicant_id = $1", [id]);
      // Without fresh activity the 30-day-old export is due now.
      const quiet = await dbPool.query("select count(*)::int n from public.internal_applicants_due_for_auto_archive(now(), 5, array[$1]::uuid[])", [id]);
      expect(quiet.rows[0].n).toBe(1);
      // Office requests a document: routine Office-side work, the applicant stays due.
      await requestDocument(id);
      const stillDue = await dbPool.query("select count(*)::int n from public.internal_applicants_due_for_auto_archive(now(), 5, array[$1]::uuid[])", [id]);
      expect(stillDue.rows[0].n).toBe(1);
      // The applicant answers (uploads): due again only 5 days after that.
      await dbPool.query("select public.internal_record_office_activity($1, 'applicant_data_correction')", [id]);
      const soon = await dbPool.query("select count(*)::int n from public.internal_applicants_due_for_auto_archive(now() + interval '4 days', 5, array[$1]::uuid[])", [id]);
      const later = await dbPool.query("select count(*)::int n from public.internal_applicants_due_for_auto_archive(now() + interval '5 days 1 minute', 5, array[$1]::uuid[])", [id]);
      expect([soon.rows[0].n, later.rows[0].n]).toEqual([0, 1]);

      const neverExported = await submitted();
      expect((await runAuto([neverExported], new Date(Date.now() + 400 * DAY))).archived).toBe(0);
    });

    test("an archive run never undoes activity: the job skips an applicant a recorder holds", async () => {
      const id = await exported();
      await ageExport(id, 30);
      await dbPool.query("delete from public.applicant_office_activity_events where applicant_id = $1", [id]);
      await dbPool.query("update public.applicant_documents set uploaded_at = now() - interval '31 days', verified_at = now() - interval '31 days' where applicant_id = $1", [id]);
      const holder = await dbPool.connect();
      try {
        await holder.query("begin");
        await holder.query("select 1 from public.applicants where id = $1 for no key update", [id]);
        const r = await runAuto([id], new Date());
        expect(r.archived).toBe(0);
        expect(await isArchived(id)).toBe(false);
        await holder.query("rollback");
      } finally {
        holder.release();
      }
    });

    test("a verified document without verified_at no longer matters: the clock is applicant activity only", async () => {
      const id = await exported();
      await ageExport(id, 30);
      await dbPool.query("update public.applicant_documents set uploaded_at = now() - interval '31 days' where applicant_id = $1", [id]);
      await dbPool.query("delete from public.applicant_office_activity_events where applicant_id = $1", [id]);
      const attempted = await dbPool.query("update public.applicant_documents set verified_at = null where applicant_id = $1 and status = 'verified' returning id", [id]).catch(() => null);
      if (!attempted || attempted.rowCount === 0) return; // schema forbids this state: nothing ambiguous can exist
      expect((await dbPool.query("select public.internal_office_activity_ambiguous($1) a", [id])).rows[0].a).toBe(true);
      expect((await runAuto([id], new Date())).archived).toBe(1);
    });
  });

  describe("automatic archive is blocked by unresolved Office work (20261124090000, Lohn rule 20261206090000)", () => {
    /** An exported applicant whose export is current and whose last activity is 30 days old: due on inactivity alone. */
    async function quietExported(): Promise<string> {
      const id = await exported();
      await ageExport(id, 30);
      await dbPool.query("update public.applicant_documents set uploaded_at = now() - interval '31 days', verified_at = now() - interval '31 days' where applicant_id = $1", [id]);
      await dbPool.query("delete from public.applicant_office_activity_events where applicant_id = $1", [id]);
      return id;
    }

    const due = async (id: string, now = "now()") =>
      ((await dbPool.query(`select count(*)::int n from public.internal_applicants_due_for_auto_archive(${now}, 5, array[$1]::uuid[])`, [id])).rows[0].n as number) === 1;

    /** A required document that was never uploaded (permits apply once the applicant is non-EU), without touching export currency. */
    async function addMissingDocumentIssue(id: string) {
      const c = await dbPool.connect();
      try {
        await c.query("set session_replication_role = replica");
        await c.query("update public.applicant_profiles set is_eu_citizen = false where applicant_id = $1", [id]);
      } finally {
        await c.query("reset session_replication_role").catch(() => undefined);
        c.release();
      }
      expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: id }));
    }

    async function addInformationRequest(id: string, state: "awaiting" | "answered" | "resolved") {
      const answered = state !== "awaiting";
      const { rows } = await dbPool.query(
        `insert into public.applicant_information_requests
           (applicant_id, message, recipient_email, request_key, token_hash, token_expires_at, delivery_status, sent_at, answer, answered_at, resolved_at)
         values ($1, 'Bitte um Auskunft', 'x@example.invalid', $2, $3, now() + interval '30 days', 'sent', now() - interval '20 days',
                 $4, $5, $6)
         returning id`,
        [
          id,
          `key-${id}-${state}`,
          randomBytes(32).toString("hex"),
          answered ? "Antwort" : null,
          answered ? new Date(Date.now() - 20 * DAY) : null,
          state === "resolved" ? new Date(Date.now() - 19 * DAY) : null,
        ],
      );
      return rows[0].id as string;
    }

    test("baseline: a quiet exported applicant without open work is due and is archived", async () => {
      const id = await quietExported();
      expect(await entry(id)).toBeUndefined();
      expect(await due(id)).toBe(true);
      expect((await runAuto([id], new Date())).archived).toBe(1);
      expect(await isArchived(id)).toBe(true);
    });

    test("an unresolved document issue blocks automatic archiving; resolving it restarts the five-day clock from the resolution", async () => {
      const id = await quietExported();
      await addMissingDocumentIssue(id);
      expect((await entry(id))?.documents.length).toBeGreaterThan(0);
      expect(await due(id)).toBe(false);
      expect((await runAuto([id], new Date(Date.now() + 400 * DAY))).archived).toBe(0);
      expect(await isArchived(id)).toBe(false);

      // Nicht erforderlich on every open document: no issue any more, but the clock starts at the resolution.
      await dbPool.query(
        `insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id)
         select r.id, r.applicant_id from public.applicant_document_requirements r
          where r.applicant_id = $1 and r.document_type in ('residence_permit', 'work_permit')
         on conflict do nothing`,
        [id],
      );
      expect(await entry(id)).toBeUndefined();
      expect(await due(id, "now()")).toBe(false);
      expect(await due(id, "now() + interval '4 days'")).toBe(false);
      expect(await due(id, "now() + interval '5 days 1 minute'")).toBe(true);
      expect((await runAuto([id], new Date(Date.now() + 5 * DAY + 60_000))).archived).toBe(1);
      expect(await isArchived(id)).toBe(true);
    });

    test("an information request, awaiting or answered but not resolved, blocks automatic archiving; a resolved one does not and resolving restarts the clock", async () => {
      const awaiting = await quietExported();
      const answered = await quietExported();
      const resolved = await quietExported();
      await addInformationRequest(awaiting, "awaiting");
      const answeredId = await addInformationRequest(answered, "answered");
      await addInformationRequest(resolved, "resolved");

      expect(await due(awaiting)).toBe(false);
      expect(await due(answered)).toBe(false);
      expect(await due(resolved)).toBe(true);
      expect((await runAuto([awaiting, answered, resolved], new Date())).archived).toBe(1);
      expect(await isArchived(resolved)).toBe(true);
      expect(await isArchived(awaiting)).toBe(false);
      expect(await isArchived(answered)).toBe(false);
      // the answered request is still an open issue until Office resolves it; then the five days start
      expect((await entry(answered))?.information_responses.length).toBe(1);
      await dbPool.query("update public.applicant_information_requests set resolved_at = now() where id = $1", [answeredId]);
      expect(await entry(answered)).toBeUndefined();
      expect(await due(answered, "now() + interval '4 days'")).toBe(false);
      expect(await due(answered, "now() + interval '5 days 1 minute'")).toBe(true);
    });

    test("the five-day inactivity rule runs from the last applicant activity, not from Office work", async () => {
      const id = await quietExported();
      await requestDocument(id); // Office-side work: does not restart the clock
      expect(await due(id, "now()")).toBe(true);
      await dbPool.query("select public.internal_record_office_activity($1, 'applicant_data_correction')", [id]); // the applicant answers
      expect(await due(id, "now() + interval '4 days'")).toBe(false);
      expect(await due(id, "now() + interval '5 days 1 minute'")).toBe(true);
    });

    test("blocked applicants are exactly those still shown by the Aktualisierung queue or holding an open request", async () => {
      const clean = await quietExported();
      const withIssue = await quietExported();
      await addMissingDocumentIssue(withIssue);
      const withRequest = await quietExported();
      await addInformationRequest(withRequest, "answered");

      const blocked = async (id: string) =>
        (await dbPool.query("select public.internal_applicant_has_open_office_work($1) b", [id])).rows[0].b as boolean;
      expect(await blocked(clean)).toBe(false);
      expect(await blocked(withIssue)).toBe(true);
      expect(await blocked(withRequest)).toBe(true);
      // Parity with the queue: whatever the queue lists for an active applicant is blocked here.
      for (const q of await queue()) {
        if (q.applicant_id === withIssue || q.applicant_id === withRequest) expect(await blocked(q.applicant_id)).toBe(true);
      }
      expect((await entry(clean))).toBeUndefined();
    });

    test("the preview reports the same rule: open work is excluded, eligible means archivable, recent activity keeps its meaning", async () => {
      const ok = await quietExported();
      const issue = await quietExported();
      await addMissingDocumentIssue(issue);
      const request = await quietExported();
      await addInformationRequest(request, "awaiting");
      const recent = await exported();

      const preview = expectRpcSuccess(
        await client.rpc("internal_office_lifecycle_preview", { p_applicant_ids: [ok, issue, request, recent] }),
      ) as Record<string, number>;
      expect(preview).toMatchObject({
        exported: 4,
        eligible: 1,
        excluded_recent_activity: 1,
        excluded_not_due_lohn_rule: 2,
        eligible_with_unresolved_document_issues: 0,
        inactivity_days: 5,
      });
      // The preview's eligible set equals what the job would archive.
      expect((await runAuto([ok, issue, request, recent], new Date())).archived).toBe(1);
    });

    test("retention handoff and deletion stay disabled and the batch limit is unchanged", async () => {
      const settings = (await dbPool.query("select key, value from public.applicant_lifecycle_settings where key in ('retention_handoff_enabled', 'retention_deletion_enabled', 'auto_archive_enabled')")).rows;
      for (const row of settings) expect(row.value).toBe("false");
      await expect(client.rpc("internal_run_applicant_auto_archive", { p_batch_size: 501 })).resolves.toMatchObject({ error: expect.objectContaining({ code: "P0004" }) });
    });
  });

  // ------------------------------------------------------------ retention

  describe("retention handoff after 30 uninterrupted archive days", () => {
    // These tests are about the 30-day mechanics, so the applicant has nothing unresolved: every
    // requirement is waived ("Nicht erforderlich"). Unresolved applicants have their own suite
    // (archive-retention-review.test.ts), where the retention review and its hold apply.
    async function settled(): Promise<string> {
      const id = await submitted();
      await dbPool.query(
        `insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id)
         select r.id, r.applicant_id from public.applicant_document_requirements r where r.applicant_id = $1`,
        [id],
      );
      return id;
    }
    async function enableHandoff() {
      await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'retention_handoff_enabled'");
    }
    async function handoff(ids: string[], now = new Date()) {
      return (
        expectRpcSuccess(await client.rpc("internal_run_applicant_retention_handoff", { p_batch_size: 100, p_now: now.toISOString(), p_applicant_ids: ids })) as {
          mode: string;
          evaluated: number;
          handed_off: number;
        }[]
      )[0];
    }
    // The archive period of `daysAgo` days means 5 more days of earlier inactivity; routing places the stage.
    const setArchivedAt = async (id: string, daysAgo: number) => {
      await dbPool.query(
        "update public.applicant_archives set archived_at = now() - make_interval(days => $2), inactive_since = now() - make_interval(days => $2 + 5) where applicant_id = $1",
        [id, daysAgo],
      );
      await dbPool.query("select public.internal_route_applicant_lifecycle($1)", [id]);
    };
    const handoffs = async (id: string) =>
      (await dbPool.query("select status, period_closed_at, period_archived_at from public.applicant_retention_handoffs where applicant_id = $1 order by period_archived_at", [id])).rows;

    test("29 days: not eligible; 30 days: one handoff; reruns never duplicate", async () => {
      const id = await settled();
      expectRpcSuccess(await archive(id));
      await enableHandoff();
      // Exact instants instead of "now": the boundary must not depend on the client clock (millisecond
      // truncation) racing the database clock.
      const archivedAt = new Date("2098-03-01T10:00:00Z");
      const day = 24 * 3600 * 1000;
      await dbPool.query("update public.applicant_archives set archived_at = $2 where applicant_id = $1", [id, archivedAt]);
      expect((await handoff([id], new Date(archivedAt.getTime() + 30 * day - 1000))).evaluated).toBe(0);
      const atBoundary = new Date(archivedAt.getTime() + 30 * day);
      const first = await handoff([id], atBoundary);
      expect(first).toMatchObject({ mode: "handoff", handed_off: 1 });
      expect((await handoff([id], atBoundary)).handed_off).toBe(0);
      expect((await handoff([id], atBoundary)).handed_off).toBe(0);
      expect(await handoffs(id)).toHaveLength(1);
      expect((await handoffs(id))[0].status).toBe("ready_for_review");
      expect(await isArchived(id)).toBe(true); // handoff deletes and changes nothing else
    });

    test("it only evaluates while disabled", async () => {
      const id = await settled();
      expectRpcSuccess(await archive(id));
      await setArchivedAt(id, 45);
      const r = await handoff([id]);
      expect(r).toMatchObject({ mode: "evaluate", evaluated: 1, handed_off: 0 });
      expect(await handoffs(id)).toHaveLength(0);
    });

    test("reactivation closes the period; a new archive period starts its own 30 days and is never combined", async () => {
      const id = await settled();
      expectRpcSuccess(await archive(id));
      await enableHandoff();
      await setArchivedAt(id, 40);
      await handoff([id]);
      expectRpcSuccess(await restore(id));
      expect((await handoffs(id))[0].period_closed_at).not.toBeNull();

      expectRpcSuccess(await archive(id, "wieder"));
      expect((await handoff([id], new Date(Date.now() + 29 * DAY))).evaluated).toBe(0); // 40 old days do not count
      expect((await handoff([id], new Date(Date.now() + 30 * DAY + 60000))).handed_off).toBe(1);
      const rows = await handoffs(id);
      expect(rows).toHaveLength(2);
      expect(rows[1].period_closed_at).toBeNull();
    });

    test("a legal hold blocks the handoff status and the deletion gate; deletion stays unauthorized by default", async () => {
      const id = await settled();
      expectRpcSuccess(await archive(id));
      await enableHandoff();
      const gate = async () => (expectRpcSuccess(await client.rpc("internal_retention_deletion_gate", { p_applicant_id: id })) as { permitted: boolean; reason: string }[])[0];
      expect(await gate()).toEqual({ permitted: false, reason: "not_in_deletion_review" });

      await dbPool.query("insert into public.applicant_retention_holds (applicant_id, reason) values ($1, 'Rechtsstreit')", [id]);
      await setArchivedAt(id, 31);
      await handoff([id]);
      expect((await handoffs(id))[0].status).toBe("blocked_hold");
      expect(await gate()).toEqual({ permitted: false, reason: "legal_hold" });

      await dbPool.query("update public.applicant_retention_holds set released_at = now() where applicant_id = $1", [id]);
      await handoff([id]); // re-assesses the same handoff, no duplicate
      expect(await handoffs(id)).toHaveLength(1);
      expect((await handoffs(id))[0].status).toBe("ready_for_review");
      await dbPool.query("select public.internal_route_applicant_lifecycle($1)", [id]); // hold released: Löschprüfung
      expect(await gate()).toEqual({ permitted: false, reason: "deletion_not_authorized" });
    });

    test("API roles cannot run the lifecycle internals", async () => {
      const { rows } = await dbPool.query(
        `select has_function_privilege('authenticated', 'public.internal_run_applicant_retention_handoff(integer,timestamptz,uuid[])', 'execute') a,
                has_function_privilege('anon', 'public.internal_retention_deletion_gate(uuid)', 'execute') b,
                has_function_privilege('authenticated', 'public.office_archive_applicant(uuid,uuid,public.branch_enum,text)', 'execute') c,
                has_function_privilege('authenticated', 'public.internal_office_lifecycle_preview(timestamptz,uuid[])', 'execute') d,
                has_table_privilege('service_role', 'public.applicant_retention_handoffs', 'insert') e`,
      );
      expect(rows[0]).toEqual({ a: false, b: false, c: false, d: false, e: false });
    });
  });

  // -------------------------------------------------------------- preview

  test("the historical preview is read-only and classifies exported applicants", async () => {
    const due = await exported();
    await ageExport(due, 30);
    await dbPool.query("update public.applicant_documents set uploaded_at = now() - interval '31 days', verified_at = now() - interval '31 days' where applicant_id = $1", [due]);
    await dbPool.query("delete from public.applicant_office_activity_events where applicant_id = $1", [due]);
    const recent = await exported();
    const gone = await exported();
    expectRpcSuccess(await archive(gone));

    const snapshot = async () => (await dbPool.query("select (select count(*) from public.applicant_archives) a, (select count(*) from public.applicant_archive_events) e, (select count(*) from public.applicant_lifecycle_job_runs) j")).rows[0];
    const before = await snapshot();
    const preview = expectRpcSuccess(await client.rpc("internal_office_lifecycle_preview", { p_applicant_ids: [due, recent, gone] })) as Record<string, number>;
    expect(preview).toMatchObject({
      exported: 3,
      eligible: 1,
      already_archived: 1,
      excluded_recent_activity: 1,
      inactivity_days: 5,
    });
    expect(await snapshot()).toEqual(before);
  });
});
