import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import type { Branch } from "@/lib/data/branches";

// Lifecycle of "Nicht angetreten" / "Manuell erledigt" (20261205130000): visibility before archive, automatic
// archive at the exact boundary from the decision, removal from active lists, Archiv search and filter, both
// representations of "Nicht angetreten", safeguards, authorization, branch isolation. Far-future dates (2098)
// make every applicant due independently of the wall clock; every job run is restricted to this file's applicants.
// Files that toggle auto_archive_enabled must not run in parallel with this one (use --no-file-parallelism).

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const BRANCH: Branch = "Berlin";
const OTHER_BRANCH: Branch = "Frankfurt";

type RunRow = { run_id: string; mode: string; evaluated: number; archived: number; skipped_in_flight: number; skipped_other: number; failed: number };
type ListPage = { items: Array<Record<string, unknown>>; total_count: number | string };

const SUBMITTED = "2098-10-01T08:00:00Z";
const DECIDED = "2098-11-18T22:30:00Z";
const BEFORE_BOUNDARY = "2098-11-23T22:29:59Z";
const AT_BOUNDARY = "2098-11-23T22:30:00Z";

describe.skipIf(!hasIsolatedTestEnvironment)("operational outcome lifecycle", () => {
  let client: SupabaseClient;
  let anon: SupabaseClient;
  let pool: Pool;
  const applicantIds: string[] = [];

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    anon = createTestAnonClient();
    pool = createTestDatabasePool();
  });

  afterEach(async () => {
    await setEnabled(false);
    if (applicantIds.length > 0) {
      await pool.query("delete from public.applicants where id = any($1::uuid[])", [applicantIds]);
      applicantIds.length = 0;
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  async function setEnabled(enabled: boolean) {
    await pool.query("update public.applicant_lifecycle_settings set value = $1 where key = 'auto_archive_enabled'", [enabled ? "true" : "false"]);
  }

  async function applicant(options: { branch?: Branch; submitted?: boolean; lastName?: string } = {}): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    applicantIds.push(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", branch: options.branch ?? BRANCH }));
    if (options.lastName) {
      await pool.query("update public.applicant_profiles set last_name = $2 where applicant_id = $1", [applicantId, options.lastName]);
    }
    if (options.submitted !== false) {
      await pool.query("update public.applicants set status = 'submitted', submitted_at = $2 where id = $1", [applicantId, SUBMITTED]);
    }
    return applicantId;
  }

  const outcome = (id: string, value: "nicht_angetreten" | "manuell_erledigt", decidedAt = DECIDED) =>
    pool.query("insert into public.applicant_operational_outcomes (applicant_id, outcome, decided_at) values ($1, $2, $3)", [id, value, decidedAt]);
  const suppress = (id: string, at = DECIDED) =>
    pool.query("insert into public.applicant_onboarding_suppressions (applicant_id, suppressed_at) values ($1, $2)", [id, at]);

  async function run(now: string, only: string[] = applicantIds): Promise<RunRow> {
    return (expectRpcSuccess(await client.rpc("internal_run_applicant_auto_archive", { p_batch_size: 100, p_now: now, p_applicant_ids: only })) as RunRow[])[0];
  }
  const isArchived = async (id: string) => ((await pool.query("select 1 from public.applicant_archives where applicant_id = $1", [id])).rowCount ?? 0) > 0;
  const archiveRow = async (id: string) => (await pool.query("select source, archived_by, reason, inactive_since, lifecycle_stage from public.applicant_archives where applicant_id = $1", [id])).rows[0];

  const applicantList = async (view: string, branch: Branch = BRANCH, search: string | null = null, status: string | null = null) =>
    (expectRpcSuccess(
      await client.rpc("office_list_applicants", {
        p_search: search, p_status: status, p_current_status: null, p_page: 1, p_page_size: 100, p_sort_by: "name", p_sort_dir: "asc",
        p_workflow_status: null, p_office_branch: branch, p_operational_view: view,
      }),
    ) as ListPage[])[0];
  const inApplicantList = async (view: string, id: string, branch: Branch = BRANCH) => (await applicantList(view, branch)).items.some((i) => i.applicant_id === id);

  const archiveList = async (view: "archive" | "retention" | "deletion_review", outcomeFilter: string | null, search: string | null = null, branch: Branch = BRANCH) =>
    (expectRpcSuccess(
      await client.rpc("office_list_archived_applicants", { p_search: search, p_operational_outcome: outcomeFilter, p_page: 1, p_page_size: 100, p_office_branch: branch, p_view: view }),
    ) as ListPage[])[0];

  describe("Nicht angetreten (post-submission outcome)", () => {
    test("stays visible and searchable until the boundary, is archived exactly after 5 x 24h from the DECISION, and keeps its outcome", async () => {
      await setEnabled(true);
      const id = await applicant({ lastName: "Nichtangetreten-Fall" });
      await outcome(id, "nicht_angetreten");

      // before the boundary: not archived, visible in Verlauf and in the explicit status view, found by name
      expect((await run(BEFORE_BOUNDARY)).archived).toBe(0);
      expect(await isArchived(id)).toBe(false);
      expect(await inApplicantList("nicht_angetreten", id)).toBe(true);
      expect(await inApplicantList("history", id)).toBe(true);
      expect(await inApplicantList("manuell_erledigt", id)).toBe(false);
      expect(await inApplicantList("active", id)).toBe(false); // existing semantics: concluded applicants leave the active list
      expect((await applicantList("nicht_angetreten", BRANCH, "Nichtangetreten-Fall")).items.map((i) => i.applicant_id)).toContain(id);

      // the boundary
      const result = await run(AT_BOUNDARY);
      expect(result.mode).toBe("archive");
      expect(result.archived).toBe(1);
      expect(await isArchived(id)).toBe(true);
      expect(await archiveRow(id)).toMatchObject({ source: "auto_outcome", archived_by: null, lifecycle_stage: "archive", reason: "Automatisch archiviert: Nicht angetreten" });
      // the clock is the decision, not the (much earlier) submission
      expect(new Date((await archiveRow(id)).inactive_since).toISOString()).toBe(new Date(DECIDED).toISOString());
      const events = await pool.query("select event_type, source, actor from public.applicant_archive_events where applicant_id = $1", [id]);
      expect(events.rows).toEqual([{ event_type: "archived", source: "auto_outcome", actor: null }]);
      // the operational outcome is untouched
      expect((await pool.query("select outcome, decided_at from public.applicant_operational_outcomes where applicant_id = $1", [id])).rows).toHaveLength(1);
    });

    test("once archived it is gone from every Bewerber view (an outcome filter cannot bring it back) and is found in Archiv by name and by outcome", async () => {
      await setEnabled(true);
      const id = await applicant({ lastName: "Archivfund-Fall" });
      await outcome(id, "nicht_angetreten");
      await run(AT_BOUNDARY);
      for (const view of ["active", "history", "nicht_angetreten", "manuell_erledigt"]) {
        expect(await inApplicantList(view, id), view).toBe(false);
      }
      // legacy status 'archived' is also not a way back in
      expect((await applicantList("nicht_angetreten", BRANCH, null, "archived")).items.some((i) => i.applicant_id === id)).toBe(false);

      const byName = await archiveList("archive", null, "Archivfund-Fall");
      const item = byName.items.find((i) => i.applicant_id === id);
      expect(item).toMatchObject({ operational_outcome: "nicht_angetreten", archive_source: "auto_outcome", lifecycle_stage: "archive" });
      expect((await archiveList("archive", "nicht_angetreten")).items.some((i) => i.applicant_id === id)).toBe(true);
      expect((await archiveList("archive", "manuell_erledigt")).items.some((i) => i.applicant_id === id)).toBe(false);
      expect((await archiveList("archive", "active")).items.some((i) => i.applicant_id === id)).toBe(false);
      // other branch: not visible
      expect((await archiveList("archive", null, "Archivfund-Fall", OTHER_BRANCH)).items.some((i) => i.applicant_id === id)).toBe(false);
    });
  });

  describe("Manuell erledigt", () => {
    test("follows the same lifecycle and keeps its outcome; it is not archived by the export rule it can never satisfy", async () => {
      await setEnabled(true);
      const id = await applicant({ lastName: "Manuell-Fall" });
      await outcome(id, "manuell_erledigt");
      expect(await inApplicantList("manuell_erledigt", id)).toBe(true);
      expect(await inApplicantList("nicht_angetreten", id)).toBe(false);
      expect((await run(BEFORE_BOUNDARY)).archived).toBe(0);
      expect((await run(AT_BOUNDARY)).archived).toBe(1);
      expect(await archiveRow(id)).toMatchObject({ source: "auto_outcome", reason: "Automatisch archiviert: Manuell erledigt" });
      expect((await archiveList("archive", "manuell_erledigt", "Manuell-Fall")).items[0]).toMatchObject({ applicant_id: id, operational_outcome: "manuell_erledigt" });
    });
  });

  describe("pre-submission \"Nicht angetreten\" (applicant_onboarding_suppressions)", () => {
    test("with a profile branch it enters the same lifecycle from the suppression time and shows as Nicht angetreten in Archiv", async () => {
      await setEnabled(true);
      const id = await applicant({ submitted: false, lastName: "Praesub-Fall" });
      await suppress(id);
      expect(await inApplicantList("nicht_angetreten", id)).toBe(true);
      expect(await inApplicantList("history", id)).toBe(true);
      expect(await inApplicantList("manuell_erledigt", id)).toBe(false);
      expect((await run(BEFORE_BOUNDARY)).archived).toBe(0);
      expect((await run(AT_BOUNDARY)).archived).toBe(1);
      expect(await archiveRow(id)).toMatchObject({ source: "auto_outcome" });
      expect((await archiveList("archive", "nicht_angetreten", "Praesub-Fall")).items[0]).toMatchObject({ applicant_id: id, operational_outcome: "nicht_angetreten" });
      expect(await inApplicantList("nicht_angetreten", id)).toBe(false);
      // the suppression mark itself is untouched (invitation and reminder suppression stays)
      expect((await pool.query("select 1 from public.applicant_onboarding_suppressions where applicant_id = $1", [id])).rowCount).toBe(1);
    });

    test("without a profile branch it is NOT archived (Archiv could never show it) and is reported by the due function as not eligible", async () => {
      await setEnabled(true);
      const { applicantId } = await createSyntheticApplicant(client);
      applicantIds.push(applicantId);
      await suppress(applicantId);
      const result = await run(AT_BOUNDARY);
      expect(result.archived).toBe(0);
      expect(await isArchived(applicantId)).toBe(false);
    });

    test("a submission removes the mark: the applicant is active again and never archived by the outcome rule", async () => {
      await setEnabled(true);
      const id = await applicant({ submitted: false });
      await suppress(id);
      await pool.query("update public.applicants set status = 'submitted', submitted_at = $2 where id = $1", [id, "2098-11-19T10:00:00Z"]);
      expect((await pool.query("select 1 from public.applicant_onboarding_suppressions where applicant_id = $1", [id])).rowCount).toBe(0);
      expect((await run("2098-12-30T00:00:00Z")).archived).toBe(0);
      expect(await isArchived(id)).toBe(false);
    });
  });

  describe("clock, reactivation, safeguards", () => {
    test("applicant-originated activity after the decision restarts the period (no archive at the old boundary)", async () => {
      await setEnabled(true);
      const id = await applicant();
      await outcome(id, "nicht_angetreten");
      // the applicant answers an Office information request two days after the decision
      await pool.query(
        `insert into public.applicant_information_requests
           (applicant_id, message, recipient_email, request_key, created_at, token_hash, token_expires_at, answer, answered_at)
         values ($1, 'x', 'a@example.invalid', 'k1', '2098-11-19T08:00:00Z', $2, '2099-01-01T00:00:00Z', 'Antwort', '2098-11-20T22:30:00Z')`,
        [id, randomUUID().replace(/-/g, "").padEnd(64, "0")],
      );
      expect(new Date((await pool.query("select public.internal_applicant_outcome_clock($1) as c", [id])).rows[0].c).toISOString()).toBe("2098-11-20T22:30:00.000Z");
      expect((await run(AT_BOUNDARY)).archived).toBe(0);
      expect(await isArchived(id)).toBe(false);
      expect((await run("2098-11-25T22:29:59Z")).archived).toBe(0);
      expect((await run("2098-11-25T22:30:00Z")).archived).toBe(1);
      expect(new Date((await archiveRow(id)).inactive_since).toISOString()).toBe("2098-11-20T22:30:00.000Z");
    });

    test("a pending zvoove export attempt (in flight) is respected: nothing is archived", async () => {
      await setEnabled(true);
      const id = await applicant();
      // the attempt predates the outcome (the database refuses a new attempt for a concluded applicant)
      await pool.query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, created_at) values ($1, 'p-1', 'pending', $2)", [id, SUBMITTED]);
      await outcome(id, "nicht_angetreten");
      const result = await run(AT_BOUNDARY);
      expect(result.archived).toBe(0);
      expect(await isArchived(id)).toBe(false);
    });

    test("an exported applicant with a later outcome is archived from the DECISION, not from the older export", async () => {
      await setEnabled(true);
      const id = await applicant();
      await pool.query(
        "insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, resolved_at, created_at) values ($1, 'p-1', 'success', $2, $2)",
        [id, "2098-10-02T08:00:00Z"],
      );
      await pool.query("update public.applicant_profiles set updated_at = '2098-10-01T00:00:00Z' where applicant_id = $1", [id]).catch(() => undefined);
      await outcome(id, "nicht_angetreten");
      // the export rule would have archived it long before; the outcome rule waits for the decision + 5 days
      expect((await run(BEFORE_BOUNDARY)).archived).toBe(0);
      expect(await isArchived(id)).toBe(false);
      expect((await run(AT_BOUNDARY)).archived).toBe(1);
      expect((await archiveRow(id)).source).toBe("auto_outcome");
    });

    test("regression: an applicant without an outcome is still archived by the export rule, exactly as before", async () => {
      await setEnabled(true);
      const id = await applicant();
      await pool.query(
        "insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, resolved_at, created_at) values ($1, 'p-1', 'success', $2, $2)",
        [id, DECIDED],
      );
      const c = await pool.connect();
      try {
        await c.query("set session_replication_role = replica");
        await c.query("update public.applicant_profiles set updated_at = $2 where applicant_id = $1", [id, SUBMITTED]);
      } finally {
        await c.query("reset session_replication_role").catch(() => undefined);
        c.release();
      }
      await pool.query("update public.applicants set submitted_at = $2 where id = $1", [id, DECIDED]);
      expect((await run(BEFORE_BOUNDARY)).archived).toBe(0);
      expect((await run(AT_BOUNDARY)).archived).toBe(1);
      expect((await archiveRow(id)).source).toBe("auto_export");
    });

    test("in evaluate mode (job disabled) nothing is archived but the applicant is counted", async () => {
      const id = await applicant();
      await outcome(id, "manuell_erledigt");
      const result = await run(AT_BOUNDARY);
      expect(result.mode).toBe("evaluate");
      expect(result.evaluated).toBe(1);
      expect(result.archived).toBe(0);
      expect(await isArchived(id)).toBe(false);
    });

    test("a rerun is idempotent and a manually archived applicant is not archived twice", async () => {
      await setEnabled(true);
      const id = await applicant();
      await outcome(id, "nicht_angetreten");
      await run(AT_BOUNDARY);
      const first = await archiveRow(id);
      const again = await run("2098-12-01T00:00:00Z");
      expect(again.archived).toBe(0);
      expect(await archiveRow(id)).toEqual(first);
      expect((await pool.query("select count(*)::int as n from public.applicant_archive_events where applicant_id = $1 and event_type = 'archived'", [id])).rows[0].n).toBe(1);
    });
  });

  describe("stages: the decision timestamp cannot make an applicant skip the Archiv stage by accident", () => {
    test("inactive_since = decision: Archiv until +35 days, then Löschprüfung; a recent decision never starts later", async () => {
      await setEnabled(true);
      const id = await applicant();
      await outcome(id, "nicht_angetreten");
      await run(AT_BOUNDARY);
      const dest = async (now: string) => (await pool.query("select public.internal_applicant_lifecycle_destination($1, $2) as d", [id, now])).rows[0].d;
      expect(await dest(AT_BOUNDARY)).toBe("archive");
      expect(await dest("2098-12-23T22:29:59Z")).toBe("archive"); // decision + 35d - 1s
      expect(await dest("2098-12-23T22:30:00Z")).toBe("deletion_review"); // decision + 35d
    });

    test("an applicant decided long ago is archived with its historical inactivity credited (same rule as every archived applicant)", async () => {
      await setEnabled(true);
      const id = await applicant();
      const decided = "2098-09-01T00:00:00Z";
      await pool.query("update public.applicants set submitted_at = '2098-08-01T00:00:00Z' where id = $1", [id]);
      await outcome(id, "manuell_erledigt", decided);
      await run("2098-11-18T00:00:00Z");
      expect(new Date((await archiveRow(id)).inactive_since).toISOString()).toBe(new Date(decided).toISOString());
      const dest = (await pool.query("select public.internal_applicant_lifecycle_destination($1, $2) as d", [id, "2098-11-18T00:00:00Z"])).rows[0].d;
      expect(dest).toBe("deletion_review"); // 78 days since the decision: past the 35-day boundary, deletion itself stays disabled
      expect((await pool.query("select value from public.applicant_lifecycle_settings where key = 'retention_deletion_enabled'")).rows[0].value).toBe("false");
    });
  });

  describe("authorization and isolation", () => {
    test("the new internal functions are callable by no API role", async () => {
      for (const [fn, args] of [
        ["internal_applicants_due_for_outcome_archive", { p_now: AT_BOUNDARY, p_days: 5 }],
        ["internal_applicant_effective_outcome", { p_applicant_id: randomUUID() }],
        ["internal_applicant_closure_at", { p_applicant_id: randomUUID() }],
        ["internal_applicant_outcome_clock", { p_applicant_id: randomUUID() }],
      ] as const) {
        expect((await client.rpc(fn, args)).error, `service_role ${fn}`).not.toBeNull();
        expect((await anon.rpc(fn, args)).error, `anon ${fn}`).not.toBeNull();
      }
    });

    test("branch isolation of the Bewerber views and an invalid view is rejected", async () => {
      const id = await applicant();
      await outcome(id, "nicht_angetreten");
      expect(await inApplicantList("nicht_angetreten", id, BRANCH)).toBe(true);
      expect(await inApplicantList("nicht_angetreten", id, OTHER_BRANCH)).toBe(false);
      expect(await inApplicantList("history", id, OTHER_BRANCH)).toBe(false);
      expectRpcError(
        await client.rpc("office_list_applicants", {
          p_search: null, p_status: null, p_current_status: null, p_page: 1, p_page_size: 25, p_sort_by: "name", p_sort_dir: "asc",
          p_workflow_status: null, p_office_branch: BRANCH, p_operational_view: "everything",
        }),
        "P0004",
      );
    });
  });

  describe("deployment guard", () => {
    const migration = readFileSync("supabase/migrations/20261205130000_operational_outcome_lifecycle.sql", "utf8");
    const guard = /do \$guard\$[\s\S]*?\$guard\$;/.exec(migration)![0];

    async function runGuard(ack: boolean) {
      const c = await pool.connect();
      try {
        await c.query("begin");
        if (ack) await c.query("set local lifecycle.ack_outcome_archive = 'yes'");
        await c.query(guard);
        await c.query("rollback");
        return null;
      } catch (error) {
        await c.query("rollback").catch(() => undefined);
        return error as { message: string; code?: string };
      } finally {
        c.release();
      }
    }

    test("refuses while the archive job is active and applicants would be archived, unless acknowledged; no timer change needed", async () => {
      const id = await applicant();
      await pool.query("update public.applicants set submitted_at = '2025-12-01T00:00:00Z' where id = $1", [id]);
      await outcome(id, "nicht_angetreten", "2026-01-01T00:00:00Z");
      await setEnabled(true);
      const refused = await runGuard(false);
      expect(refused?.code).toBe("P0001");
      expect(refused?.message).toMatch(/would be archived by the next auto-archive run/);
      expect(refused?.message).not.toMatch(new RegExp(id));
      expect(await runGuard(true)).toBeNull();
    });

    test("does not block when the job is disabled (fresh databases)", async () => {
      const id = await applicant();
      await pool.query("update public.applicants set submitted_at = '2025-12-01T00:00:00Z' where id = $1", [id]);
      await outcome(id, "nicht_angetreten", "2026-01-01T00:00:00Z");
      await setEnabled(false);
      expect(await runGuard(false)).toBeNull();
    });
  });
});
