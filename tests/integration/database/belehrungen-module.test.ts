import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  verifyRequiredDocumentsForTest,
} from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type Counts = {
  count_exportiert: number | string;
  count_geschickt: number | string;
  count_noch_offen: number | string;
  count_abgegeben: number | string;
};
type ListItem = Record<string, unknown> & { applicant_id: string };
type ListPage = { items: ListItem[]; total_count: number | string };

const ZVOOVE_SUCCESS_STATUSES = ["success", "already_current", "partial_success"] as const;

describe.skipIf(!hasIsolatedTestEnvironment)("Belehrungen module foundation (B1)", () => {
  let client: SupabaseClient;
  let anonClient: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  let officeUserId: string;
  const officeEmail = generateSyntheticOfficeEmail();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    anonClient = createTestAnonClient();
    dbPool = createTestDatabasePool();
    const officeUser = await ensureTestOfficeUser(client, {
      email: officeEmail,
      password: "Test-Password-1!",
      fullName: `Belehrungen Tester ${Date.now()}`,
    });
    officeUserId = officeUser.userId;
  });

  afterEach(async () => {
    const applicantIds = tracker.getTrackedApplicantIds();
    if (applicantIds.length > 0) {
      // belehrung_cycles.applicant_id is ON DELETE RESTRICT (compliance
      // evidence); invitations cascade from their cycle.
      await dbPool.query(`delete from public.belehrung_cycles where applicant_id = any($1::uuid[])`, [applicantIds]);
      await dbPool.query(
        `delete from public.applicant_zvoove_document_exports
         where applicant_document_id in (select id from public.applicant_documents where applicant_id = any($1::uuid[]))`,
        [applicantIds],
      );
    }
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
  });

  async function exportReadyLinkedApplicant(): Promise<{ applicantId: string; pnr: string }> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    await verifyRequiredDocumentsForTest(client, applicantId, officeUserId, tracker, "Mannheim");
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: true,
        p_privacy_notice_version: "v1",
      }),
    );
    expectRpcSuccess(
      await client.rpc("office_transition_applicant_workflow", {
        p_applicant_id: applicantId,
        p_target_status: "export_ready",
        p_office_user_id: officeUserId,
        p_clarification_reason: null,
        p_office_branch: "Mannheim",
      }),
    );
    const pnr = `belehrungen-${Date.now()}-${randomUUID()}`;
    expectRpcSuccess(
      await client.rpc("zvoove_create_link", {
        p_applicant_id: applicantId,
        p_personalnummer: pnr,
        p_resource_type: "candidate",
        p_zvoove_resource_id: "300000001",
        p_zvoove_office_id: 100,
      }),
    );
    return { applicantId, pnr };
  }

  /** Runs a real acquire -> finalize export attempt; returns after finalize. */
  async function runExportAttempt(applicantId: string, status: string): Promise<void> {
    const claimed = expectRpcSuccess(
      await client.rpc("zvoove_export_acquire_claim", {
        p_applicant_id: applicantId,
        p_office_branch: "Mannheim",
        p_office_user_id: officeUserId,
      }),
    ) as Array<Record<string, unknown>>;
    expectRpcSuccess(
      await client.rpc("zvoove_export_finalize_attempt", {
        p_claim_token: claimed[0].export_claim_token as string,
        p_status: status,
        p_error_code: status === "failed" || status === "verification_failed" ? "unexpected_status" : null,
        p_attempted_fields: [],
        p_resolved_resource_type: "candidate",
        p_resolved_resource_id: "300000001",
      }),
    );
  }

  async function confirmedExportedApplicant(status: string = "success") {
    const applicant = await exportReadyLinkedApplicant();
    await runExportAttempt(applicant.applicantId, status);
    return applicant;
  }

  async function counts(branch = "Mannheim"): Promise<Record<"exportiert" | "geschickt" | "noch_offen" | "abgegeben", number>> {
    const [row] = expectRpcSuccess(await client.rpc("office_get_belehrungen_summary", { p_office_branch: branch })) as Counts[];
    return {
      exportiert: Number(row.count_exportiert),
      geschickt: Number(row.count_geschickt),
      noch_offen: Number(row.count_noch_offen),
      abgegeben: Number(row.count_abgegeben),
    };
  }

  async function listView(view: string, branch = "Mannheim", page = 1, pageSize = 100): Promise<ListPage> {
    const [row] = expectRpcSuccess(
      await client.rpc("office_list_belehrungen", {
        p_view: view,
        p_page: page,
        p_page_size: pageSize,
        p_office_branch: branch,
      }),
    ) as ListPage[];
    return row;
  }

  function insertCycle(applicantId: string, overrides: { cycleNumber?: number; origin?: string; status?: string } = {}) {
    const status = overrides.status ?? "pending";
    const submitted = status === "submitted";
    return dbPool.query(
      `insert into public.belehrung_cycles
         (applicant_id, cycle_number, origin, status, period_start,
          folgebelehrung_completed_at, sicherheitsbelehrung_completed_at, submitted_at, next_renewal_due_on)
       values ($1, $2, $3, $4, '2026-10-01',
          $5, $5, $6, $7)
       returning id`,
      [
        applicantId,
        overrides.cycleNumber ?? 1,
        overrides.origin ?? "initial",
        status,
        submitted || status === "in_progress" ? "2026-10-02T08:00:00Z" : null,
        submitted ? "2026-10-03T08:00:00Z" : null,
        submitted ? "2027-10-03" : null,
      ],
    );
  }

  describe("Exportiert — confirmed Zvoove exports only", () => {
    test.each(ZVOOVE_SUCCESS_STATUSES)("a full-scope '%s' attempt makes the employee Exportiert, with the linked Personalnummer", async (status) => {
      const before = await counts();
      const { applicantId, pnr } = await confirmedExportedApplicant(status);

      const after = await counts();
      expect(after.exportiert).toBe(before.exportiert + 1);

      const page = await listView("exportiert");
      const item = page.items.find((i) => i.applicant_id === applicantId);
      expect(item).toMatchObject({ applicant_id: applicantId, personalnummer: pnr, cycle_status: null });
      expect(typeof item!.exported_at).toBe("string");
    });

    test.each(["failed", "verification_failed"])("a '%s' attempt is not an export", async (status) => {
      const before = await counts();
      const { applicantId } = await exportReadyLinkedApplicant();
      await runExportAttempt(applicantId, status);

      expect(await counts()).toEqual(before);
      expect((await listView("exportiert")).items.some((i) => i.applicant_id === applicantId)).toBe(false);
    });

    test("a pending (claimed, unfinished) attempt, a linked Personalnummer alone, or a ZIP export is not an export", async () => {
      const before = await counts();
      const { applicantId } = await exportReadyLinkedApplicant();
      // Linked Personalnummer only so far.
      expect(await counts()).toEqual(before);

      // Pending attempt (claim acquired, never finalized).
      expectRpcSuccess(
        await client.rpc("zvoove_export_acquire_claim", {
          p_applicant_id: applicantId,
          p_office_branch: "Mannheim",
          p_office_user_id: officeUserId,
        }),
      );
      expect(await counts()).toEqual(before);

      // ZIP export record.
      expectRpcSuccess(
        await client.rpc("office_record_applicant_export", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_office_user_id: officeUserId,
          p_generated_filename: "Belehrungen_Zip.zip",
        }),
      );
      expect(await counts()).toEqual(before);
      expect((await listView("exportiert")).items.some((i) => i.applicant_id === applicantId)).toBe(false);
    });

    test("a later documents-only attempt neither duplicates the employee nor moves exported_at", async () => {
      const before = await counts();
      const { applicantId } = await confirmedExportedApplicant("success");
      const firstExportedAt = (await listView("exportiert")).items.find((i) => i.applicant_id === applicantId)!.exported_at;

      const claimed = expectRpcSuccess(
        await client.rpc("zvoove_export_acquire_claim", {
          p_applicant_id: applicantId,
          p_office_branch: "Mannheim",
          p_office_user_id: officeUserId,
          p_scope: "documents_only",
        }),
      ) as Array<Record<string, unknown>>;
      expectRpcSuccess(
        await client.rpc("zvoove_export_finalize_attempt", {
          p_claim_token: claimed[0].export_claim_token as string,
          p_status: "success",
          p_error_code: null,
          p_attempted_fields: [],
          p_resolved_resource_type: "candidate",
          p_resolved_resource_id: "300000001",
        }),
      );

      expect((await counts()).exportiert).toBe(before.exportiert + 1);
      const rows = (await listView("exportiert")).items.filter((i) => i.applicant_id === applicantId);
      expect(rows).toHaveLength(1);
      expect(rows[0].exported_at).toBe(firstExportedAt);
    });

    test("branch scoping: another branch sees neither the count nor the row", async () => {
      const { applicantId } = await confirmedExportedApplicant();

      expect((await listView("exportiert", "Hannover")).items.some((i) => i.applicant_id === applicantId)).toBe(false);
      expectRpcError(
        await client.rpc("office_get_belehrung_employee", { p_applicant_id: applicantId, p_office_branch: "Hannover" }),
        "P0002",
      );
    });

    test("list rows carry a closed set of keys — no email, phone, ids of users, or document data", async () => {
      const { applicantId } = await confirmedExportedApplicant();
      const item = (await listView("exportiert")).items.find((i) => i.applicant_id === applicantId)!;

      expect(Object.keys(item).sort()).toEqual(
        [
          "applicant_id",
          "cycle_status",
          "exported_at",
          "first_name",
          "folgebelehrung_completed_at",
          "invited_at",
          "is_historical",
          "last_name",
          "next_renewal_due_on",
          "personalnummer",
          "sicherheitsbelehrung_completed_at",
          "submitted_at",
        ].sort(),
      );
    });

    test("pagination counts the full set while returning only the requested page", async () => {
      await confirmedExportedApplicant();
      await confirmedExportedApplicant();

      const first = await listView("exportiert", "Mannheim", 1, 1);
      expect(first.items).toHaveLength(1);
      expect(Number(first.total_count)).toBeGreaterThanOrEqual(2);
      const second = await listView("exportiert", "Mannheim", 2, 1);
      expect(second.items).toHaveLength(1);
      expect(second.items[0].applicant_id).not.toBe(first.items[0].applicant_id);
    });
  });

  describe("employee detail", () => {
    test("returns exactly name, Personalnummer, email and phone for an exported employee", async () => {
      const { applicantId, pnr } = await confirmedExportedApplicant();
      const { rows: expected } = await dbPool.query(
        `select p.first_name, p.last_name, a.email, p.contact_phone
         from public.applicants a join public.applicant_profiles p on p.applicant_id = a.id where a.id = $1`,
        [applicantId],
      );

      const [row] = expectRpcSuccess(
        await client.rpc("office_get_belehrung_employee", { p_applicant_id: applicantId, p_office_branch: "Mannheim" }),
      ) as Array<Record<string, unknown>>;

      expect(Object.keys(row).sort()).toEqual(
        ["applicant_id", "email", "first_name", "last_name", "personalnummer", "phone"].sort(),
      );
      expect(row).toMatchObject({
        applicant_id: applicantId,
        first_name: expected[0].first_name,
        last_name: expected[0].last_name,
        personalnummer: pnr,
        email: expected[0].email,
        phone: expected[0].contact_phone,
      });
    });

    test("an exportable-but-not-exported applicant and an unknown id are indistinguishable (P0002)", async () => {
      const { applicantId } = await exportReadyLinkedApplicant();

      expectRpcError(
        await client.rpc("office_get_belehrung_employee", { p_applicant_id: applicantId, p_office_branch: "Mannheim" }),
        "P0002",
      );
      expectRpcError(
        await client.rpc("office_get_belehrung_employee", { p_applicant_id: randomUUID(), p_office_branch: "Mannheim" }),
        "P0002",
      );
    });

    test("branch and id are required", async () => {
      expectRpcError(await client.rpc("office_get_belehrung_employee", { p_applicant_id: randomUUID() }), "P0004");
    });
  });

  describe("Geschickt / Noch offen / Abgegeben — database-backed, empty until cycles exist", () => {
    test("an exported employee with no cycle appears only under Exportiert", async () => {
      const before = await counts();
      const { applicantId } = await confirmedExportedApplicant();

      const after = await counts();
      expect(after.geschickt).toBe(before.geschickt);
      expect(after.noch_offen).toBe(before.noch_offen);
      expect(after.abgegeben).toBe(before.abgegeben);
      for (const view of ["geschickt", "noch_offen", "abgegeben"]) {
        expect((await listView(view)).items.some((i) => i.applicant_id === applicantId)).toBe(false);
      }
    });

    test.each([
      ["invited", "geschickt"],
      ["in_progress", "noch_offen"],
      ["submitted", "abgegeben"],
    ] as const)("a current cycle in status '%s' is counted and listed under %s only, and no longer under Exportiert", async (status, view) => {
      const { applicantId } = await confirmedExportedApplicant();
      const before = await counts();
      await insertCycle(applicantId, { status });

      const after = await counts();
      expect(after[view]).toBe(before[view] + 1);
      // Exportiert = awaiting the first provider-accepted invitation: a cycle past 'pending' leaves it.
      expect(after.exportiert).toBe(before.exportiert - 1);
      for (const other of ["geschickt", "noch_offen", "abgegeben"] as const) {
        if (other !== view) expect(after[other]).toBe(before[other]);
      }
      expect((await listView(view)).items.some((i) => i.applicant_id === applicantId && i.cycle_status === status)).toBe(true);
    });

    test("a pending cycle (created, not yet invited) stays under Exportiert only", async () => {
      const { applicantId } = await confirmedExportedApplicant();
      const before = await counts();
      await insertCycle(applicantId, { status: "pending" });
      expect(await counts()).toEqual(before);
    });

    test("only the CURRENT (highest-numbered) cycle classifies the employee; history is retained", async () => {
      const { applicantId } = await confirmedExportedApplicant();
      await insertCycle(applicantId, { cycleNumber: 1, status: "submitted" });
      let after = await counts();
      const abgegebenBefore = after.abgegeben;

      // Manual early renewal: a NEW cycle, the old one is untouched.
      await insertCycle(applicantId, { cycleNumber: 2, origin: "manual_early", status: "invited" });
      after = await counts();
      expect(after.abgegeben).toBe(abgegebenBefore - 1);
      expect((await listView("geschickt")).items.some((i) => i.applicant_id === applicantId)).toBe(true);

      const { rows } = await dbPool.query(
        `select cycle_number, status, origin from public.belehrung_cycles where applicant_id = $1 order by cycle_number`,
        [applicantId],
      );
      expect(rows).toEqual([
        { cycle_number: 1, status: "submitted", origin: "initial" },
        { cycle_number: 2, status: "invited", origin: "manual_early" },
      ]);
    });
  });

  describe("schema constraints", () => {
    test("a cycle cannot be created for an applicant without a confirmed full export (P0003)", async () => {
      const { applicantId } = await exportReadyLinkedApplicant();
      await expect(insertCycle(applicantId)).rejects.toMatchObject({ code: "P0003" });
    });

    test("one open cycle per applicant; cycle_number is unique per applicant", async () => {
      const { applicantId } = await confirmedExportedApplicant();
      await insertCycle(applicantId, { cycleNumber: 1, status: "invited" });

      await expect(insertCycle(applicantId, { cycleNumber: 2, status: "pending" })).rejects.toMatchObject({
        code: "23505",
        constraint: "belehrung_cycles_one_open_per_applicant",
      });
      await expect(insertCycle(applicantId, { cycleNumber: 1, status: "submitted" })).rejects.toMatchObject({
        code: "23505",
        constraint: "belehrung_cycles_applicant_cycle_number_key",
      });
    });

    test("submission fields and status must agree", async () => {
      const { applicantId } = await confirmedExportedApplicant();
      await expect(
        dbPool.query(
          `insert into public.belehrung_cycles (applicant_id, cycle_number, origin, status, period_start)
           values ($1, 1, 'initial', 'submitted', '2026-10-01')`,
          [applicantId],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        dbPool.query(
          `insert into public.belehrung_cycles (applicant_id, cycle_number, origin, status, period_start, submitted_at)
           values ($1, 1, 'initial', 'invited', '2026-10-01', now())`,
          [applicantId],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });

    test("origin and status are closed vocabularies", async () => {
      const { applicantId } = await confirmedExportedApplicant();
      await expect(insertCycle(applicantId, { origin: "whenever" })).rejects.toMatchObject({ code: "23514" });
      await expect(insertCycle(applicantId, { status: "done" })).rejects.toMatchObject({ code: "23514" });
    });

    test("an applicant with a cycle cannot be deleted (RESTRICT keeps compliance evidence)", async () => {
      const { applicantId } = await confirmedExportedApplicant();
      await insertCycle(applicantId, { status: "invited" });
      await expect(dbPool.query(`delete from public.applicants where id = $1`, [applicantId])).rejects.toMatchObject({
        code: "23503",
      });
    });

    test("invitation history is append-only per cycle and cascades from its cycle", async () => {
      const { applicantId } = await confirmedExportedApplicant();
      const { rows } = await insertCycle(applicantId, { status: "invited" });
      const cycleId = rows[0].id;

      await dbPool.query(
        `insert into public.belehrung_invitations (cycle_id, status, sent_at) values ($1, 'sent', now())`,
        [cycleId],
      );
      await dbPool.query(`insert into public.belehrung_invitations (cycle_id, status, error_code) values ($1, 'failed', 'smtp')`, [cycleId]);
      await expect(
        dbPool.query(`insert into public.belehrung_invitations (cycle_id, status) values ($1, 'sent')`, [cycleId]),
      ).rejects.toMatchObject({ code: "23514" });

      const [item] = (await listView("geschickt")).items.filter((i) => i.applicant_id === applicantId);
      expect(typeof item.invited_at).toBe("string");

      await dbPool.query(`delete from public.belehrung_cycles where id = $1`, [cycleId]);
      const { rows: left } = await dbPool.query(`select 1 from public.belehrung_invitations where cycle_id = $1`, [cycleId]);
      expect(left).toHaveLength(0);
    });
  });

  describe("invitation policy foundation (manual first, automation off)", () => {
    test("automatic invitations are OFF by default, with a single settings row", async () => {
      const { rows } = await dbPool.query(
        `select automatic_invitations_enabled, automatic_enabled_at, automatic_enabled_by from public.belehrung_settings`,
      );
      expect(rows).toEqual([{ automatic_invitations_enabled: false, automatic_enabled_at: null, automatic_enabled_by: null }]);

      await expect(dbPool.query(`insert into public.belehrung_settings (singleton) values (false)`)).rejects.toMatchObject({ code: "23514" });
      await expect(dbPool.query(`insert into public.belehrung_settings (singleton) values (true)`)).rejects.toMatchObject({ code: "23505" });
    });

    test("enabling automation requires a timestamp (so it can never act retroactively)", async () => {
      // BEL-P8: the cutoff guard (P0006) answers first; the original table constraint stays as the second line.
      await expect(
        dbPool.query(`update public.belehrung_settings set automatic_invitations_enabled = true`),
      ).rejects.toMatchObject({ code: "P0006" });
      const { rows } = await dbPool.query(
        `select 1 from pg_constraint where conname = 'belehrung_settings_enabled_has_timestamp' and conrelid = 'public.belehrung_settings'::regclass`,
      );
      expect(rows).toHaveLength(1);
    });

    test("settings are readable but not writable by service_role; invisible to anon", async () => {
      expect((await client.from("belehrung_settings").select("automatic_invitations_enabled")).data).toEqual([
        { automatic_invitations_enabled: false },
      ]);
      const update = await client.from("belehrung_settings").update({ automatic_invitations_enabled: true }).eq("singleton", true);
      expect(update.error?.code).toBe("42501");
      expect((await anonClient.from("belehrung_settings").select("singleton")).error?.code).toBe("42501");
    });

    test("exporting an employee never creates a cycle or invitation (no automatic sending in B1)", async () => {
      const { applicantId } = await confirmedExportedApplicant();
      const { rows } = await dbPool.query(`select count(*)::int as n from public.belehrung_cycles where applicant_id = $1`, [applicantId]);
      expect(rows[0].n).toBe(0);
      // Scoped to this employee: test files run in parallel against one database.
      const { rows: inv } = await dbPool.query(
        `select count(*)::int as n from public.belehrung_invitations i join public.belehrung_cycles c on c.id = i.cycle_id where c.applicant_id = $1`,
        [applicantId],
      );
      expect(inv[0].n).toBe(0);
    });

    test("at most one live invitation per cycle; a failed attempt can be retried", async () => {
      const { applicantId } = await confirmedExportedApplicant();
      const { rows } = await insertCycle(applicantId, { status: "pending" });
      const cycleId = rows[0].id;

      await dbPool.query(`insert into public.belehrung_invitations (cycle_id, status, error_code) values ($1, 'failed', 'smtp')`, [cycleId]);
      await dbPool.query(`insert into public.belehrung_invitations (cycle_id, status) values ($1, 'pending')`, [cycleId]);
      await expect(
        dbPool.query(`insert into public.belehrung_invitations (cycle_id, status) values ($1, 'pending')`, [cycleId]),
      ).rejects.toMatchObject({ code: "23505", constraint: "belehrung_invitations_one_live_per_cycle" });
      await expect(
        dbPool.query(`insert into public.belehrung_invitations (cycle_id, status, sent_at) values ($1, 'sent', now())`, [cycleId]),
      ).rejects.toMatchObject({ code: "23505", constraint: "belehrung_invitations_one_live_per_cycle" });
    });

    test("idempotency keys are unique; trigger is manual/automatic only", async () => {
      const a = await confirmedExportedApplicant();
      const b = await confirmedExportedApplicant();
      const cycleA = (await insertCycle(a.applicantId, { status: "pending" })).rows[0].id;
      const cycleB = (await insertCycle(b.applicantId, { status: "pending" })).rows[0].id;
      const key = `auto:${randomUUID()}`;

      await dbPool.query(`insert into public.belehrung_invitations (cycle_id, trigger, idempotency_key) values ($1, 'automatic', $2)`, [cycleA, key]);
      await expect(
        dbPool.query(`insert into public.belehrung_invitations (cycle_id, trigger, idempotency_key) values ($1, 'automatic', $2)`, [cycleB, key]),
      ).rejects.toMatchObject({ code: "23505", constraint: "belehrung_invitations_idempotency_key_key" });
      await expect(
        dbPool.query(`insert into public.belehrung_invitations (cycle_id, trigger) values ($1, 'cron')`, [cycleB]),
      ).rejects.toMatchObject({ code: "23514" });
      const { rows } = await dbPool.query(`select trigger from public.belehrung_invitations where cycle_id = $1`, [cycleA]);
      expect(rows[0].trigger).toBe("automatic");
    });
  });

  describe("validation and security", () => {
    test("branch is required and the view is a closed vocabulary", async () => {
      expectRpcError(await client.rpc("office_get_belehrungen_summary", {}), "P0004");
      expectRpcError(await client.rpc("office_list_belehrungen", { p_view: "exportiert" }), "P0004");
      expectRpcError(
        await client.rpc("office_list_belehrungen", { p_view: "alle", p_office_branch: "Mannheim" }),
        "P0004",
      );
      expectRpcError(
        await client.rpc("office_list_belehrungen", { p_view: "exportiert", p_page: 0, p_office_branch: "Mannheim" }),
        "P0004",
      );
      expectRpcError(
        await client.rpc("office_list_belehrungen", { p_view: "exportiert", p_page_size: 101, p_office_branch: "Mannheim" }),
        "P0004",
      );
    });

    test("anon can neither call the RPCs nor read the new tables", async () => {
      expect((await anonClient.rpc("office_get_belehrungen_summary", { p_office_branch: "Mannheim" })).error?.code).toBe("42501");
      expect(
        (await anonClient.rpc("office_list_belehrungen", { p_view: "exportiert", p_office_branch: "Mannheim" })).error?.code,
      ).toBe("42501");
      expect(
        (await anonClient.rpc("office_get_belehrung_employee", { p_applicant_id: randomUUID(), p_office_branch: "Mannheim" })).error?.code,
      ).toBe("42501");

      for (const table of ["belehrung_cycles", "belehrung_invitations", "belehrung_settings"] as const) {
        const { data, error } = await anonClient.from(table).select("*").limit(1);
        expect(error?.code).toBe("42501");
        expect(data).toBeNull();
      }
    });

    test("service_role can read but not write the new tables directly; internal helpers are not callable", async () => {
      const { applicantId } = await confirmedExportedApplicant();

      for (const table of ["belehrung_cycles", "belehrung_invitations"] as const) {
        expect((await client.from(table).select("id").limit(1)).error).toBeNull();
      }
      const insert = await client.from("belehrung_cycles").insert({
        applicant_id: applicantId,
        cycle_number: 1,
        origin: "initial",
        period_start: "2026-10-01",
      });
      expect(insert.error?.code).toBe("42501");

      expect((await client.rpc("internal_belehrung_confirmed_exports", { p_branch: "Mannheim" })).error?.code).toBe("42501");
      expect((await client.rpc("internal_belehrung_current_cycles")).error?.code).toBe("42501");
    });

    test("the legacy PDF-era tables are untouched (still present, unreferenced by the new RPCs)", async () => {
      const { rows } = await dbPool.query(
        `select count(*)::int as n from information_schema.tables
         where table_schema = 'public'
           and table_name in ('applicant_belehrungen','belehrung_returns','belehrung_send_attempts','belehrung_return_tokens')`,
      );
      expect(rows[0].n).toBe(4);
    });
  });
});
