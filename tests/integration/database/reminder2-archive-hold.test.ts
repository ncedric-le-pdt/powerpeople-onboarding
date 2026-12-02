import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool, PoolClient } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { ensureTestLohnUser, generateSyntheticLohnEmail, markLohnCompleted, openLohnArchiveRuleWindow, setLohnArchiveRuleEffectiveAt } from "../../helpers/lohn-fixtures";
import { expectRpcSuccess } from "../../helpers/rpc";
import { BRANCH_VALUES, type Branch } from "@/lib/data/branches";

// LCM-01 standalone correction (supabase/migrations/20261130000000_reminder2_archive_hold.sql): an outstanding
// Reminder 2 protects an exported applicant from automatic archiving for a bounded time, and a failed Reminder 2
// attempt to the same address is not repeated within 12 hours.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const INFECTION = "infection_protection_instruction";

type Status = "claimed" | "sent" | "failed";
type JobRow = { mode: string; evaluated: number; archived: number; skipped_in_flight: number; skipped_other: number; failed: number };

describe.skipIf(!hasIsolatedTestEnvironment)("Reminder 2 archive hold", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  let officeUserId: string;
  let lohnUserId: string;
  let originalEffectiveAt: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    originalEffectiveAt = await openLohnArchiveRuleWindow(dbPool);
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    lohnUserId = (await ensureTestLohnUser(client, { email: generateSyntheticLohnEmail(), password: "Test-Password-1!", branch: "Mannheim" })).userId;
  });

  afterEach(async () => {
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await setLohnArchiveRuleEffectiveAt(dbPool, originalEffectiveAt);
    await deleteTestOfficeUser(client, officeEmail);
    await dbPool.end();
  });

  // ------------------------------------------------------------------------------------------------ fixtures
  const HOUR = 3600 * 1000;
  const DAY = 24 * HOUR;
  const at = (base: Date | string, ms: number) => new Date(new Date(base).getTime() + ms);
  const ago = (ms: number) => new Date(Date.now() - ms);

  /** Runs fixture statements without triggers (backdating only). */
  async function backdated(run: (c: PoolClient) => Promise<unknown>) {
    const c = await dbPool.connect();
    try {
      await c.query("set session_replication_role = replica");
      await run(c);
    } finally {
      await c.query("reset session_replication_role").catch(() => undefined);
      c.release();
    }
  }

  /**
   * A submitted applicant with a current successful export, completed by Lohn long ago (Lohn archive rule,
   * 20261206090000); the Infektionsschutz document is outstanding, which is what the Reminder 2 hold is about.
   */
  async function exported(submittedAt: Date, branch: Branch = "Mannheim", options: { resolved?: boolean } = {}) {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", branch }));
    expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = $2 where id = $1", [applicantId, submittedAt]);
    await backdated((c) => c.query("update public.applicant_profiles set updated_at = $2 where applicant_id = $1", [applicantId, submittedAt]));
    await exportAttempt(applicantId, "success", at(submittedAt, HOUR));
    // resolved: the document is waived ("Nicht erforderlich", before the completion), so nothing is outstanding and no hold exists
    await markLohnCompleted(dbPool, applicantId, { waiveRequirements: options.resolved === true });
    return applicantId;
  }

  async function exportAttempt(applicantId: string, status: string, when: Date, scope = "full") {
    await dbPool.query(
      `insert into public.applicant_zvoove_export_attempts
         (applicant_id, personalnummer, status, scope, resolved_resource_type, resolved_zvoove_resource_id, created_at, resolved_at)
       values ($1, 'p-1', $2, $3, 'candidate', 'z-1', $4, case when $2 = 'pending' then null else $4::timestamptz end)`,
      [applicantId, status, scope, when],
    );
  }

  async function reminder(
    applicantId: string,
    category: "standard" | "infection_protection",
    status: Status,
    when: Date,
    options: { version?: 1 | 2; email?: string; tokenId?: string } = {},
  ): Promise<string> {
    const { rows } = await dbPool.query(
      `insert into public.applicant_document_reminders
         (applicant_id, reminder_type, reminder_category, status, schedule_version, created_at, sent_at, recipient_email, missing_document_types, recovery_token_id)
       values ($1, 'automatic_reminder', $2, $3, $4, $5, case when $3 = 'sent' then $5::timestamptz end, $6, array[$7], $8)
       returning id`,
      [applicantId, category, status, options.version ?? 2, when, options.email ?? "x@example.invalid", INFECTION, options.tokenId ?? null],
    );
    return rows[0].id as string;
  }

  const holdUntil = async (id: string) =>
    (await dbPool.query("select public.internal_applicant_reminder2_hold_until($1) as h", [id])).rows[0].h as Date | null;

  const isDue = async (id: string, now: Date) =>
    ((await dbPool.query("select 1 from public.internal_applicants_due_for_auto_archive($1, 5, array[$2]::uuid[])", [now, id])).rowCount ?? 0) > 0;

  /** The Reminder 2 clause of the archive selection on its own: no hold, or the hold has ended by `now`. */
  const holdReleased = async (id: string, now: Date) => {
    const until = await holdUntil(id);
    return until === null || until.getTime() <= now.getTime();
  };

  const isArchived = async (id: string) =>
    ((await dbPool.query("select 1 from public.applicant_archives where applicant_id = $1", [id])).rowCount ?? 0) > 0;

  const rowsOf = async (id: string, category = "infection_protection") =>
    (await dbPool.query(
      "select status from public.applicant_document_reminders where applicant_id = $1 and reminder_category = $2 and reminder_type = 'automatic_reminder' order by created_at",
      [id, category],
    )).rows.map((r) => r.status as Status);

  async function claim(id: string, email = "x@example.invalid", db: Pool | PoolClient = dbPool): Promise<string | null> {
    const { rows } = await db.query(
      "select reminder_id from public.claim_automatic_document_reminder($1, 'infection_protection', $2, array[$3])",
      [id, email, INFECTION],
    );
    return (rows[0]?.reminder_id as string) ?? null;
  }

  async function finalize(reminderId: string, status: "sent" | "failed") {
    expectRpcSuccess(
      await client.rpc("finalize_automatic_document_reminder", {
        p_reminder_id: reminderId,
        p_expected_category: "infection_protection",
        p_status: status,
        p_recovery_token_id: null,
      }),
    );
  }

  const isCandidate = async (id: string) =>
    (expectRpcSuccess(
      await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "infection_protection", p_effective_from: "2000-01-01T00:00:00Z" }),
    ) as { applicant_id: string }[]).some((r) => r.applicant_id === id);

  /**
   * The real archive job, restricted to the given applicants. It takes a global advisory lock that other test
   * files need too, so it is called only where the job itself matters (dates are checked with isDue). The switch is turned on and restored inside
   * one transaction, so no other session ever sees it enabled. "locked" means another test file's run holds the
   * job's advisory lock at that moment: try again.
   */
  async function runJobIn(c: PoolClient, ids: string[], now: Date): Promise<JobRow> {
    const before = (await c.query("select value from public.applicant_lifecycle_settings where key = 'auto_archive_enabled' for update")).rows[0].value;
    await c.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'auto_archive_enabled'");
    const { rows } = await c.query("select * from public.internal_run_applicant_auto_archive(100, $1, $2::uuid[])", [now, ids]);
    await c.query("update public.applicant_lifecycle_settings set value = $1 where key = 'auto_archive_enabled'", [before]);
    return rows[0] as JobRow;
  }

  async function runJob(ids: string[], now: Date): Promise<JobRow> {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const c = await dbPool.connect();
      try {
        await c.query("begin");
        const result = await runJobIn(c, ids, now);
        await c.query("commit");
        if (result.mode !== "locked") return result;
      } catch (error) {
        await c.query("rollback").catch(() => undefined);
        throw error;
      } finally {
        c.release();
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("archive job stayed locked");
  }

  describe("every branch", () => {
    test.each(BRANCH_VALUES)("%s: an outstanding Reminder 2 holds archiving, then releases it", async (branch) => {
      const submitted = new Date("2098-11-24T10:00:00Z");
      const id = await exported(submitted, branch);
      await reminder(id, "standard", "sent", new Date("2098-11-25T21:47:00Z"));
      const sixDaysLater = new Date("2098-11-30T03:30:00Z");
      expect(await holdUntil(id)).not.toBeNull();
      expect(await isDue(id, sixDaysLater)).toBe(false);
      await reminder(id, "infection_protection", "sent", new Date("2098-11-30T21:47:00Z"));
      expect(await holdReleased(id, new Date("2098-12-03T21:46:59Z"))).toBe(false);
      expect(await holdReleased(id, new Date("2098-12-04T03:30:00Z"))).toBe(true);
      // the outstanding Infektionsschutz document keeps blocking on its own (Lohn archive rule, 20261206090000)
      expect(await isDue(id, new Date("2098-12-04T03:30:00Z"))).toBe(false);
    });
  });

  // ------------------------------------------------------------------------------------------------ the production case
  describe("the four production-like applicants", () => {
    const SUBMITTED = ["2098-11-24T10:27:00Z", "2098-11-24T11:40:00Z", "2098-11-24T13:05:00Z", "2098-11-24T14:43:00Z"];
    const R1 = new Date("2098-11-25T21:47:00Z");
    const run = (day: string) => new Date(`2098-${day}T03:30:00Z`);

    async function four() {
      const ids: string[] = [];
      for (const submitted of SUBMITTED) {
        const id = await exported(new Date(submitted));
        await reminder(id, "standard", "sent", R1);
        ids.push(id);
      }
      return ids;
    }

    test("survive the 30 November run; after Reminder 2 on 30 November the hold ends on 4 December, but the outstanding document still blocks archiving", async () => {
      const ids = await four();
      expect((await runJob(ids, run("11-30"))).archived).toBe(0);
      for (const id of ids) await reminder(id, "infection_protection", "sent", new Date("2098-11-30T21:47:00Z"));
      for (const day of ["12-01", "12-02", "12-03"]) {
        for (const id of ids) expect(await holdReleased(id, run(day))).toBe(false);
      }
      for (const id of ids) expect(await holdReleased(id, run("12-04"))).toBe(true);
      // Lohn archive rule (20261206090000): outstanding documents block, whatever the hold says
      expect((await runJob(ids, run("12-04"))).archived).toBe(0);
      expect((await runJob(ids, run("12-04"))).evaluated).toBe(0);
      const events = await dbPool.query("select count(*)::int as n from public.applicant_archive_events where applicant_id = any($1::uuid[])", [ids]);
      expect(events.rows[0].n).toBe(0);
    });

    test("if Reminder 2 only fails, the hold ends on its own on 3 December; with the document resolved they are archived then", async () => {
      const ids = await four();
      for (const id of ids) await reminder(id, "infection_protection", "failed", new Date("2098-11-30T21:47:00Z"));
      for (const day of ["11-30", "12-01", "12-02"]) {
        for (const id of ids) expect(await holdReleased(id, run(day))).toBe(false);
      }
      for (const id of ids) expect(await holdReleased(id, run("12-03"))).toBe(true);
      expect((await runJob(ids, run("12-03"))).archived).toBe(0); // the document is still outstanding
      // Lohn resolved the documents ("Nicht erforderlich", dated before the submissions so the clock is unchanged): nothing holds them any more
      for (const id of ids) {
        await dbPool.query(
          `insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id, waived_at)
           select r.id, r.applicant_id, '2098-11-23T00:00:00Z' from public.applicant_document_requirements r where r.applicant_id = $1`,
          [id],
        );
      }
      expect((await runJob(ids, run("12-03"))).archived).toBe(4);
    });

    test("the five-day rule is unchanged for them: without the hold they were due on 30 November", async () => {
      const ids = await four();
      for (const id of ids) {
        const { rows } = await dbPool.query("select public.internal_applicant_qualifying_activity($1) + interval '120 hours' <= $2 as five_days", [id, run("11-30")]);
        expect(rows[0].five_days).toBe(true);
        expect(await isDue(id, run("11-30"))).toBe(false);
      }
    });
  });

  // ------------------------------------------------------------------------------------------------ hold boundaries
  describe("hold end", () => {
    const SUB = new Date("2098-03-01T12:00:00Z");
    const R1 = at(SUB, DAY);
    const cases: [string, Status | null, Date, Date][] = [
      ["Reminder 2 not sent: Reminder 1 + 7 days", null, R1, at(R1, 7 * DAY)],
      ["only failed rows: unchanged anchor", "failed", at(R1, 6 * DAY), at(R1, 7 * DAY)],
      ["unresolved: claim + 3 days", "claimed", at(R1, 5 * DAY), at(R1, 8 * DAY)],
      ["sent: sent + 3 days", "sent", at(R1, 5 * DAY), at(R1, 8 * DAY)],
    ];

    test.each(cases)("%s, the hold ends exactly at the end and not a second earlier", async (_label, status, when, end) => {
      const id = await exported(SUB);
      await reminder(id, "standard", "sent", R1);
      if (status) await reminder(id, "infection_protection", status, when);
      expect((await holdUntil(id))?.toISOString()).toBe(end.toISOString());
      expect(await holdReleased(id, at(end, -1000))).toBe(false);
      expect(await holdReleased(id, end)).toBe(true);
    });

    test("never later than submission + 21 days", async () => {
      const lateR1 = await exported(SUB);
      await reminder(lateR1, "standard", "sent", at(SUB, 15 * DAY));
      expect((await holdUntil(lateR1))?.toISOString()).toBe(at(SUB, 21 * DAY).toISOString());
      const lateR2 = await exported(SUB);
      await reminder(lateR2, "standard", "sent", at(SUB, 14 * DAY));
      await reminder(lateR2, "infection_protection", "sent", at(SUB, 19.5 * DAY));
      expect((await holdUntil(lateR2))?.toISOString()).toBe(at(SUB, 21 * DAY).toISOString());
      expect(await holdReleased(lateR2, at(SUB, 21 * DAY))).toBe(true);
    });

    test("a job outage cannot extend it: long after the end the hold is simply over (the outstanding document still blocks archiving)", async () => {
      const id = await exported(SUB);
      await reminder(id, "standard", "sent", R1);
      expect(await holdReleased(id, at(SUB, 200 * DAY))).toBe(true);
      expect(await isDue(id, at(SUB, 200 * DAY))).toBe(false); // Lohn archive rule (20261206090000)
    });
  });

  // ------------------------------------------------------------------------------------------------ who is never held
  describe("no hold where Reminder 2 cannot or need not be sent", () => {
    const SUB = new Date("2098-03-01T12:00:00Z");
    const R1 = at(SUB, DAY);
    const NOW = at(SUB, 5 * DAY + HOUR);

    async function held() {
      const id = await exported(SUB);
      await reminder(id, "standard", "sent", R1);
      expect(await isDue(id, NOW)).toBe(false);
      return id;
    }
    const requirement = async (id: string) =>
      (await dbPool.query("select id from public.applicant_document_requirements where applicant_id = $1 and document_type = $2", [id, INFECTION])).rows[0].id as string;
    async function document(id: string, status: "uploaded" | "verified" | "rejected") {
      await backdated(async (c) =>
        c.query(
          `insert into public.applicant_documents (applicant_id, requirement_id, document_type, storage_path, original_filename, mime_type, file_size, status, uploaded_at)
           values ($1, $2, $3, $4, 'd.pdf', 'application/pdf', 1, $5, $6)`,
          [id, await requirement(id), INFECTION, `synthetic/${randomUUID()}`, status, SUB],
        ),
      );
    }

    test.each(["uploaded", "verified"] as const)("a %s document ends the hold", async (status) => {
      const id = await held();
      await document(id, status);
      expect(await holdUntil(id)).toBeNull();
    });

    test("a rejected document is still outstanding and stays held", async () => {
      const id = await held();
      await document(id, "rejected");
      expect(await holdUntil(id)).not.toBeNull();
    });

    test("Nicht erforderlich ends the hold", async () => {
      const id = await held();
      await dbPool.query("insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id) values ($1, $2)", [await requirement(id), id]);
      expect(await holdUntil(id)).toBeNull();
      expect(await isDue(id, NOW)).toBe(true);
    });

    test("Erledigt ends the hold", async () => {
      const id = await held();
      await dbPool.query(
        "insert into public.applicant_document_requirement_completions (requirement_id, applicant_id, completed_at) values ($1, $2, $3)",
        [await requirement(id), id, at(R1, HOUR)],
      );
      expect(await holdUntil(id)).toBeNull();
      // Erledigt is a resolution: Lohn archive rule 20261206090000 restarts the five days at the completion (R1 + 1h)
      expect(await isDue(id, NOW)).toBe(false);
      expect(await isDue(id, at(R1, HOUR + 5 * DAY - 1000))).toBe(false);
      expect(await isDue(id, at(R1, HOUR + 5 * DAY))).toBe(true);
    });

    test("a suppression introduced during the hold ends it", async () => {
      const id = await held();
      await dbPool.query("insert into public.applicant_onboarding_suppressions (applicant_id) values ($1)", [id]);
      expect(await holdUntil(id)).toBeNull();
      expect(await isDue(id, NOW)).toBe(false); // no hold any more, but the outstanding document still blocks (20261206090000)
    });

    test.each(["nicht_angetreten", "manuell_erledigt"])("the outcome %s introduced during the hold ends it", async (outcome) => {
      const id = await held();
      await dbPool.query("insert into public.applicant_operational_outcomes (applicant_id, outcome) values ($1, $2)", [id, outcome]);
      expect(await holdUntil(id)).toBeNull();
    });

    test("pre-V2: a schedule 1 Reminder 1 gives no hold", async () => {
      const id = await exported(SUB);
      await reminder(id, "standard", "sent", R1, { version: 1 });
      expect(await holdUntil(id)).toBeNull();
      expect(await isDue(id, NOW)).toBe(false); // no hold, but the outstanding document blocks (20261206090000)
    });

    test("pre-V2: an old sent Infektionsschutz row blocks Reminder 2 for good, so there is no hold", async () => {
      const id = await exported(SUB);
      await reminder(id, "standard", "sent", R1);
      await reminder(id, "infection_protection", "sent", at(SUB, -DAY), { version: 1 });
      expect(await holdUntil(id)).toBeNull();
    });

    test("no Reminder 1, or only an unresolved or failed one, gives no hold", async () => {
      for (const status of [null, "claimed", "failed"] as const) {
        const id = await exported(SUB);
        if (status) await reminder(id, "standard", status, R1);
        expect(await holdUntil(id)).toBeNull();
        expect(await isDue(id, NOW)).toBe(false); // no hold, but the outstanding document blocks (20261206090000)
      }
    });

    test("an applicant who is not submitted gets no hold", async () => {
      const id = await held();
      await dbPool.query("update public.applicants set status = 'in_progress' where id = $1", [id]);
      expect(await holdUntil(id)).toBeNull();
    });

    test("stale export data stays unarchivable before and after the hold", async () => {
      // Real past dates: the later data change must really be newer than the export.
      const id = await exported(ago(30 * DAY), "Mannheim", { resolved: true });
      await reminder(id, "standard", "sent", ago(29 * DAY));
      expect(await isDue(id, new Date())).toBe(true);
      await dbPool.query("update public.applicant_profiles set first_name = first_name || 'x' where applicant_id = $1", [id]);
      expect(await isDue(id, new Date())).toBe(false);
      expect(await isDue(id, new Date("2099-06-01T00:00:00Z"))).toBe(false);
    });

    test("an unresolved partial export stays unarchivable after the hold", async () => {
      const id = await held();
      await exportAttempt(id, "partial_success", at(SUB, 2 * HOUR), "documents_only");
      expect(await isDue(id, new Date("2099-06-01T00:00:00Z"))).toBe(false);
    });

    test("an in-flight export is still never archived by the job after the hold", async () => {
      const id = await exported(SUB, "Mannheim", { resolved: true });
      await reminder(id, "standard", "sent", R1);
      expect(await isDue(id, at(SUB, 30 * DAY))).toBe(true);
      await exportAttempt(id, "pending", at(SUB, 2 * HOUR));
      // the Lohn archive rule excludes it at selection (not evaluated at all); it is never archived
      const result = await runJob([id], at(SUB, 30 * DAY));
      expect(result.evaluated).toBe(0);
      expect(result.archived).toBe(0);
      expect(await isArchived(id)).toBe(false);
    });
  });

  // ------------------------------------------------------------------------------------------------ manual archive and restore
  describe("manual archive and restore", () => {
    async function heldNow() {
      const id = await exported(ago(6 * DAY));
      const token = (await dbPool.query(
        "insert into public.applicant_recovery_tokens (applicant_id, token_hash, expires_at) values ($1, $2, now() + interval '2 days') returning id",
        [id, randomUUID()],
      )).rows[0].id as string;
      await reminder(id, "standard", "sent", ago(2 * DAY), { tokenId: token });
      expect(await holdUntil(id)).not.toBeNull();
      return { id, token };
    }

    test("Lohn can archive a held applicant; Office is refused for an exported one exactly as before; the link is untouched", async () => {
      const { id, token } = await heldNow();
      const office = await dbPool.query("select outcome from public.office_archive_applicant($1, $2, 'Mannheim', 'Test')", [id, officeUserId]);
      expect(office.rows[0].outcome).toBe("exported_to_lohn");
      const lohn = await dbPool.query("select outcome from public.lohn_archive_applicant($1, $2, 'Test')", [lohnUserId, id]);
      expect(lohn.rows[0].outcome).toBe("archived");
      const link = await dbPool.query("select consumed_at, expires_at > now() as valid from public.applicant_recovery_tokens where id = $1", [token]);
      expect(link.rows[0]).toEqual({ consumed_at: null, valid: true });
      expect(await claim(id)).toBeNull();
    });

    test("an explicit restore does not revive the hold", async () => {
      const { id } = await heldNow();
      await dbPool.query("select * from public.lohn_archive_applicant($1, $2, 'Test')", [lohnUserId, id]);
      const restored = await dbPool.query("select outcome from public.lohn_restore_applicant($1, $2)", [lohnUserId, id]);
      expect(restored.rows[0].outcome).toBe("restored");
      expect(await holdUntil(id)).toBeNull();
      expect(await isArchived(id)).toBe(false);
    });
  });

  // ------------------------------------------------------------------------------------------------ claim and backoff
  describe("Reminder 2 claim", () => {
    async function reminderDue() {
      const id = await exported(ago(6 * DAY));
      await reminder(id, "standard", "sent", ago(5 * DAY + HOUR));
      return id;
    }
    const age = (reminderId: string, interval: string) =>
      dbPool.query("update public.applicant_document_reminders set created_at = now() - $2::interval where id = $1", [reminderId, interval]);

    test("sent successfully: held for three days, never claimed again", async () => {
      const id = await reminderDue();
      expect(await isCandidate(id)).toBe(true);
      const first = await claim(id);
      expect(first).toBeTruthy();
      await finalize(first!, "sent");
      expect(await isCandidate(id)).toBe(false);
      expect(await claim(id)).toBeNull();
      expect(await holdReleased(id, at(new Date(), 2 * DAY))).toBe(false);
      expect(await holdReleased(id, at(new Date(), 3 * DAY + HOUR))).toBe(true);
    });

    test("definitely rejected: repeated job runs add no attempt for 12 hours, then one", async () => {
      const id = await reminderDue();
      const first = await claim(id);
      await finalize(first!, "failed");
      // still listed (the candidate list is unchanged); the claim is what refuses
      expect(await isCandidate(id)).toBe(true);
      for (let run = 0; run < 25; run += 1) expect(await claim(id)).toBeNull();
      await age(first!, "11 hours 59 minutes");
      expect(await claim(id)).toBeNull();
      expect(await rowsOf(id)).toEqual(["failed"]);
      await age(first!, "12 hours 1 minute");
      expect(await claim(id)).toBeTruthy();
      expect(await rowsOf(id)).toEqual(["failed", "claimed"]);
    });

    test("the wait is per address: a corrected address is not delayed; spelling and case do not bypass it", async () => {
      const id = await reminderDue();
      const first = await claim(id, "x@example.invalid");
      await finalize(first!, "failed");
      expect(await claim(id, "  X@Example.INVALID ")).toBeNull();
      expect(await claim(id, "corrected@example.invalid")).toBeTruthy();
    });

    test("failed schedule 1 history does not delay a claim", async () => {
      const id = await reminderDue();
      await reminder(id, "infection_protection", "failed", ago(HOUR), { version: 1 });
      expect(await claim(id)).toBeTruthy();
    });

    test("Reminder 1 retries are not delayed", async () => {
      const id = await exported(ago(2 * DAY));
      await reminder(id, "standard", "failed", ago(60 * 1000));
      const { rows } = await dbPool.query("select reminder_id from public.claim_automatic_document_reminder($1, 'standard', 'x@example.invalid', array[$2])", [id, INFECTION]);
      expect(rows).toHaveLength(1);
    });

    test("uncertain: never listed or claimed again by the job path, held for three days, row untouched", async () => {
      const id = await reminderDue();
      const first = await claim(id);
      expect(await isCandidate(id)).toBe(false);
      expect(await claim(id)).toBeNull();
      expect(await holdReleased(id, at(new Date(), 2 * DAY))).toBe(false);
      expect(await holdReleased(id, at(new Date(), 3 * DAY + HOUR))).toBe(true);
      await age(first!, "2 days");
      expect(await isCandidate(id)).toBe(false);
      expect(await rowsOf(id)).toEqual(["claimed"]);
    });
  });

  // ------------------------------------------------------------------------------------------------ concurrency
  describe("claim and archive running at the same time", () => {
    // The hold from Reminder 1 has ended here, so only the claim or the archive decides the outcome.
    async function holdOver() {
      // resolved: due on the Lohn rule (an outstanding document would block archiving on its own)
      const id = await exported(ago(10 * DAY), "Mannheim", { resolved: true });
      await reminder(id, "standard", "sent", ago(8 * DAY));
      expect(await isDue(id, new Date())).toBe(true);
      return id;
    }
    async function waitsForLock(pid: number) {
      for (let i = 0; i < 100; i += 1) {
        const { rows } = await dbPool.query("select wait_event_type from pg_stat_activity where pid = $1", [pid]);
        if (rows[0]?.wait_event_type === "Lock") return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    }

    test("claim first: the job skips the uncommitted claim; after the commit an outstanding document keeps blocking the archive", async () => {
      const id = await holdOver();
      const claimer = await dbPool.connect();
      try {
        await claimer.query("begin");
        expect(await claim(id, "x@example.invalid", claimer)).toBeTruthy();
        const during = await runJob([id], new Date());
        expect(during.archived).toBe(0);
        expect(during.skipped_other).toBe(1);
        await claimer.query("commit");
      } finally {
        await claimer.query("rollback").catch(() => undefined);
        claimer.release();
      }
      expect(await rowsOf(id)).toEqual(["claimed"]);

      // Lohn archive rule (20261206090000): the Reminder 2 claim no longer protects an applicant by itself (its hold needs an
      // outstanding document, and an outstanding document already blocks automatic archiving). Re-open the document:
      await dbPool.query("delete from public.applicant_document_requirement_waivers where applicant_id = $1", [id]);
      expect(await holdUntil(id)).not.toBeNull();
      expect((await runJob([id], new Date())).evaluated).toBe(0);
      expect(await isArchived(id)).toBe(false);
    });

    test("archive first: the claim waits for the archive to commit and then records nothing", async () => {
      const id = await holdOver();
      const archiver = await dbPool.connect();
      const claimer = await dbPool.connect();
      try {
        const pid = (await claimer.query("select pg_backend_pid() as pid")).rows[0].pid as number;
        let result: JobRow;
        for (;;) {
          await archiver.query("begin");
          result = await runJobIn(archiver, [id], new Date());
          if (result.mode !== "locked") break;
          await archiver.query("rollback");
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(result.archived).toBe(1);
        const pending = claim(id, "x@example.invalid", claimer);
        expect(await waitsForLock(pid)).toBe(true);
        await archiver.query("commit");
        expect(await pending).toBeNull();
      } finally {
        await archiver.query("rollback").catch(() => undefined);
        archiver.release();
        claimer.release();
      }
      expect(await isArchived(id)).toBe(true);
      expect(await rowsOf(id)).toEqual([]);
    });

    test("parallel claims and archive runs never leave an archived applicant with a new claim after the archive", async () => {
      const ids = await Promise.all(Array.from({ length: 6 }, holdOver));
      await Promise.all([runJob(ids, new Date()), ...ids.map((id) => claim(id))]);
      for (const id of ids) {
        const archived = await isArchived(id);
        const rows = await rowsOf(id);
        expect(rows.length <= 1).toBe(true);
        // The job skips an applicant a claim holds (skipped_other); the others are archived. archived_at is the job's
        // transaction start, so a claim that committed during the run may carry a later created_at: no ordering is
        // inferred here. A claim attempted after the archive committed is refused ('archive first' test).
        if (!archived) expect(rows).toEqual(["claimed"]);
      }
    });
  });

  // ------------------------------------------------------------------------------------------------ security and migration
  const PROPERTIES = `
    select p.proname,
           pg_get_function_identity_arguments(p.oid) as arguments,
           md5(pg_get_functiondef(p.oid)) as fingerprint,
           pg_get_userbyid(p.proowner) as owner,
           p.prosecdef as security_definer,
           array_to_string(p.proconfig, ',') as config,
           p.proacl::text as acl
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('claim_automatic_document_reminder', 'internal_applicants_due_for_auto_archive', 'internal_applicant_reminder2_hold_until')
    order by p.proname`;

  test("security properties and grants: unchanged for the two functions, closed for the new one", async () => {
    const { rows } = await dbPool.query(PROPERTIES);
    expect(rows.map((r) => ({ proname: r.proname, owner: r.owner, security_definer: r.security_definer, config: r.config, acl: r.acl }))).toEqual([
      { proname: "claim_automatic_document_reminder", owner: "postgres", security_definer: true, config: 'search_path=""', acl: "{postgres=X/postgres,service_role=X/postgres}" },
      { proname: "internal_applicant_reminder2_hold_until", owner: "postgres", security_definer: true, config: 'search_path=""', acl: "{postgres=X/postgres}" },
      { proname: "internal_applicants_due_for_auto_archive", owner: "postgres", security_definer: true, config: 'search_path=""', acl: "{postgres=X/postgres}" },
    ]);
    const anon = createTestAnonClient();
    const refused = await anon.rpc("claim_automatic_document_reminder", {
      p_applicant_id: randomUUID(), p_category: "infection_protection", p_recipient_email: "x@example.invalid", p_missing_document_types: [INFECTION],
    });
    expect(refused.error?.code).toBe("42501");
    for (const c of [anon, client]) {
      expect((await c.rpc("internal_applicant_reminder2_hold_until", { p_applicant_id: randomUUID() })).error).not.toBeNull();
    }
  });

  test("the rollback script restores the exact previous definitions and grants, and can be followed by the migration again", async () => {
    // Fingerprints verified against production on 2026-11-26, before this migration.
    const BASELINE = {
      claim_automatic_document_reminder: "736abbb17578ea5f8c6c35d33d1d475e",
      internal_applicants_due_for_auto_archive: "4d192d4fb331f2457049fea61b2e4ffa",
    };
    const root = process.cwd();
    const script = (path: string) => readFileSync(join(root, path), "utf8").replace(/^(begin|commit);$/gm, "");
    const c = await dbPool.connect();
    try {
      await c.query("begin");
      const applied = (await c.query(PROPERTIES)).rows;
      await c.query(script("docs/rollout-lcm-01-reminder2-hold/rollback.sql"));
      const rolledBack = (await c.query(PROPERTIES)).rows;
      expect(Object.fromEntries(rolledBack.map((r) => [r.proname, r.fingerprint]))).toEqual(BASELINE);
      for (const row of rolledBack) {
        const before = applied.find((r) => r.proname === row.proname)!;
        expect({ ...row, fingerprint: null }).toEqual({ ...before, fingerprint: null });
      }
      await c.query(script("supabase/migrations/20261130000000_reminder2_archive_hold.sql"));
      // Re-applying this migration alone restores its own selection body; the deployed one is the later Lohn rule
      // (20261206090000), so only that function's fingerprint differs. Everything else, incl. its grants, is identical.
      const norm = (rows: Record<string, unknown>[]) => rows.map((r) => (r.proname === "internal_applicants_due_for_auto_archive" ? { ...r, fingerprint: null } : r));
      expect(norm((await c.query(PROPERTIES)).rows)).toEqual(norm(applied));
    } finally {
      await c.query("rollback").catch(() => undefined);
      c.release();
    }
  });
});
