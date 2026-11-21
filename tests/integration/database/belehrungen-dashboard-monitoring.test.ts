import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import type { Branch } from "@/lib/data/branches";

// Belehrungen dashboard & monitoring (Package 2): the Exportiert redefinition, the three monitoring views, and
// the Lohn read-only RPCs. Own branches (Stuttgart, plus Berlin as the foreign branch) so that other files, which run against the same
// database, cannot disturb the exact count assertions.

const PRIMARY_OFFICE = 910301;
const OTHER_OFFICE = 910302;
const BRANCH: Branch = "Stuttgart";
const OTHER_BRANCH: Branch = "Berlin";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const VIEWS = [
  "exportiert", "geschickt", "noch_offen", "abgegeben", "einladungen", "wartet_auf_mitarbeiter", "osh_fehler",
] as const;
type View = (typeof VIEWS)[number];

type ListPage = { items: Array<Record<string, unknown>>; total_count: number | string };

describe.skipIf(!hasIsolatedTestEnvironment)("Belehrungen dashboard & monitoring (Package 2)", () => {
  let client: SupabaseClient;
  let anonClient: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const otherOfficeEmail = generateSyntheticOfficeEmail();
  const lohnEmail = generateSyntheticLohnEmail();
  const otherLohnEmail = generateSyntheticLohnEmail();
  let officeUserId: string;
  let otherOfficeUserId: string;
  let lohnUserId: string;
  let otherLohnUserId: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    anonClient = createTestAnonClient();
    dbPool = createTestDatabasePool();
    for (const [office, branch] of [[PRIMARY_OFFICE, BRANCH], [OTHER_OFFICE, OTHER_BRANCH]] as const) {
      await dbPool.query(
        `insert into public.zvoove_office_branches (zvoove_office_id, branch) values ($1, $2) on conflict do nothing`,
        [office, branch],
      );
    }
    officeUserId = (
      await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", fullName: "Dashboard Tester", branch: BRANCH })
    ).userId;
    otherOfficeUserId = (
      await ensureTestOfficeUser(client, { email: otherOfficeEmail, password: "Test-Password-1!", fullName: "Anderer Standort", branch: OTHER_BRANCH })
    ).userId;
    lohnUserId = (await ensureTestLohnUser(client, { email: lohnEmail, password: "Test-Password-1!", branch: BRANCH })).userId;
    otherLohnUserId = (
      await ensureTestLohnUser(client, { email: otherLohnEmail, password: "Test-Password-1!", branch: OTHER_BRANCH })
    ).userId;
  });

  beforeEach(async () => {
    await dbPool.query(`update public.belehrung_settings set live_sending_enabled = true`);
  });

  /** Fixture rows only: triggers off so fake video/question-set references and immutability guards do not interfere. */
  async function withReplica<T>(fn: (q: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>) => Promise<T>): Promise<T> {
    const conn = await dbPool.connect();
    try {
      await conn.query(`set session_replication_role = replica`);
      return await fn((sql, params) => conn.query(sql, params));
    } finally {
      await conn.query(`reset session_replication_role`);
      conn.release();
    }
  }

  afterEach(async () => {
    await dbPool.query(`update public.belehrung_settings set live_sending_enabled = false`);
    const ids = tracker.getTrackedApplicantIds();
    if (ids.length > 0) {
      await withReplica(async (q) => {
        await q(`delete from public.belehrung_osh_mappings where training in ('sicherheit', 'folgebelehrung') and validated_by = 'dashboard-test'`);
        await q(`delete from public.belehrung_osh_exports where applicant_id = any($1::uuid[])`, [ids]);
        await q(`delete from public.belehrung_submissions where applicant_id = any($1::uuid[])`, [ids]);
        await q(`delete from public.belehrung_invitation_events where applicant_id = any($1::uuid[])`, [ids]);
        await q(`delete from public.belehrung_invitation_emails where applicant_id = any($1::uuid[])`, [ids]);
        await q(`delete from public.belehrung_cycles where applicant_id = any($1::uuid[])`, [ids]);
      });
    }
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await dbPool.query(`update public.belehrung_settings set live_sending_enabled = false`);
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestOfficeUser(client, otherOfficeEmail);
    await deleteTestLohnUser(client, lohnEmail);
    await deleteTestLohnUser(client, otherLohnEmail);
    await dbPool.query(`delete from public.zvoove_office_branches where zvoove_office_id = any($1::int[])`, [[PRIMARY_OFFICE, OTHER_OFFICE]]);
    await dbPool.end();
  });

  // ---------------------------------------------------------------- fixtures

  async function exportedApplicant(
    options: { branch?: Branch; office?: number; resourceType?: "candidate" | "employee"; resourceId?: string | null } = {},
  ): Promise<{ applicantId: string; personalnummer: string }> {
    const branch = options.branch ?? BRANCH;
    const office = options.office ?? (branch === BRANCH ? PRIMARY_OFFICE : OTHER_OFFICE);
    const resourceType = options.resourceType ?? "candidate";
    const resourceId = options.resourceId === undefined ? "300000001" : options.resourceId;
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", branch }));
    const personalnummer = `dash-${randomUUID()}`;
    await dbPool.query(
      `insert into public.zvoove_links (applicant_id, personalnummer, resource_type, zvoove_resource_id, zvoove_office_id, branch)
       values ($1, $2, $3, $4, $5, $6)`,
      [applicantId, personalnummer, resourceType, resourceId, office, branch],
    );
    await dbPool.query(
      `insert into public.applicant_zvoove_export_attempts
         (applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id, initiated_by, status, scope, resolved_at)
       values ($1, $2, $3, $4, $5, 'success', 'full', now())`,
      [applicantId, personalnummer, resourceType, resourceId, officeUserId],
    );
    return { applicantId, personalnummer };
  }

  function newToken() {
    const raw = randomBytes(32).toString("base64url");
    return createHash("sha256").update(raw).digest("hex");
  }

  /** Other files reset the gate in their own afterEach; set it again immediately before every live call. */
  const enableLive = () => dbPool.query(`update public.belehrung_settings set live_sending_enabled = true`);

  async function claim(applicantId: string, kind: "initial" | "resend" | "reminder" = "initial") {
    await enableLive();
    const result = await client.rpc("office_claim_belehrung_invitation", {
      p_applicant_id: applicantId,
      p_office_user_id: officeUserId,
      p_office_branch: BRANCH,
      p_kind: kind,
      p_token_hash: newToken(),
      p_expires_at: new Date(Date.now() + 14 * 86_400_000).toISOString(),
      p_request_key: randomUUID(),
      p_cooldown_seconds: 0,
      p_hourly_limit: 1000,
      p_historical_confirmed: true,
    });
    const row = (result.data as Array<{ outcome: string; send_id: string | null }> | null)?.[0];
    if (!row) throw new Error(`claim failed: ${result.error?.code} ${result.error?.message}`);
    return row;
  }

  async function finalize(sendId: string, outcome: "sent" | "failed" | "unknown", errorCode = "test_error") {
    return expectRpcSuccess(
      await client.rpc("office_finalize_belehrung_send", {
        p_send_id: sendId,
        p_office_user_id: officeUserId,
        p_outcome: outcome,
        p_provider_message_id: outcome === "sent" ? "msg_test" : null,
        p_error_code: outcome === "sent" ? null : errorCode,
      }),
    );
  }

  async function sendInitial(applicantId: string, outcome: "sent" | "failed" | "unknown") {
    const c = await claim(applicantId);
    expect(c.outcome).toBe("claimed");
    await finalize(c.send_id!, outcome);
    return c;
  }

  async function summary(branch: Branch = BRANCH): Promise<Record<View, number>> {
    const [row] = expectRpcSuccess(await client.rpc("office_get_belehrungen_summary", { p_office_branch: branch })) as Array<
      Record<string, number | string>
    >;
    return {
      exportiert: Number(row.count_exportiert),
      geschickt: Number(row.count_geschickt),
      noch_offen: Number(row.count_noch_offen),
      abgegeben: Number(row.count_abgegeben),
      einladungen: Number(row.count_einladungen),
      wartet_auf_mitarbeiter: Number(row.count_wartet_auf_mitarbeiter),
      osh_fehler: Number(row.count_osh_fehler),
    };
  }

  async function list(view: View, branch: Branch = BRANCH, page = 1, pageSize = 100): Promise<ListPage> {
    const [row] = expectRpcSuccess(
      await client.rpc("office_list_belehrungen", { p_view: view, p_page: page, p_page_size: pageSize, p_office_branch: branch }),
    ) as ListPage[];
    return row;
  }

  const ids = (page: ListPage, key = "applicant_id") => page.items.map((i) => i[key] as string);

  /** A submitted cycle with its immutable submission and the two pending OSH ledger rows. */
  async function submittedWithOsh(applicantId: string, status: "pending" | "failed" | "reconciliation_required" | "exported" = "pending") {
    const cycleId = randomUUID();
    const submissionId = randomUUID();
    await withReplica(async (q) => {
      await q(
        `insert into public.belehrung_cycles
           (id, applicant_id, cycle_number, origin, status, period_start, folgebelehrung_completed_at,
            sicherheitsbelehrung_completed_at, submitted_at, next_renewal_due_on)
         values ($1, $2, 1, 'initial', 'submitted', '2026-11-18', now(), now(), now(), '2027-11-18')`,
        [cycleId, applicantId],
      );
      await q(
        `insert into public.belehrung_submissions
           (id, cycle_id, applicant_id, confirmation_text_version, confirmation_text,
            sicherheit_video_id, sicherheit_question_set_id, sicherheit_video_ended_at, sicherheit_passed_at, sicherheit_renewal_due_on,
            folgebelehrung_video_id, folgebelehrung_question_set_id, folgebelehrung_video_ended_at, folgebelehrung_passed_at, folgebelehrung_renewal_due_on)
         values ($1, $2, $3, 'v', 't', $4, $5, '2026-11-18T10:00:00Z', '2026-11-18T10:05:00Z', '2027-11-18',
                 $6, $7, '2026-11-19T10:00:00Z', '2026-11-19T10:05:00Z', '2027-11-19')`,
        [submissionId, cycleId, applicantId, randomUUID(), randomUUID(), randomUUID(), randomUUID()],
      );
    });
    expectRpcSuccess(await client.rpc("internal_belehrung_osh_enqueue"));
    if (status !== "pending") {
      await withReplica(async (q) => {
        await q(
          `update public.belehrung_osh_exports set status = $2,
             zvoove_osh_id = case when $2 = 'exported' then 4711 end,
             exported_at = case when $2 = 'exported' then now() end,
             last_error_code = case when $2 in ('failed', 'reconciliation_required') then 'preread_http_404' end
           where applicant_id = $1`,
          [applicantId, status],
        );
      });
    }
    return { cycleId, submissionId };
  }

  async function approveMapping(training: "sicherheit" | "folgebelehrung", approved: boolean) {
    await withReplica(async (q) => {
      let eventId: string | null = null;
      if (approved) {
        const ev = await q(
          `insert into public.belehrung_osh_mapping_events (event_type, training, osh_type, osh_key, catalog_name, catalog_entry_sha256, actor)
           values ('proposed', $1, 'safety', '4', 'x', $2, 'dashboard-test') returning id`,
          [training, "a".repeat(64)],
        );
        eventId = ev.rows[0].id as string;
      }
      await q(
        `insert into public.belehrung_osh_mappings (training, osh_type, osh_key, catalog_name, validated_by, approval_event_id)
         values ($1, 'safety', '4', 'x', 'dashboard-test', $2) on conflict (training) do update set approval_event_id = $2, validated_by = 'dashboard-test'`,
        [training, eventId],
      );
    });
  }

  // ------------------------------------------------------- Scope B: Exportiert

  describe("Exportiert = awaiting the first provider-accepted invitation", () => {
    test("a freshly exported applicant is in Exportiert; accepted by the provider removes them from list AND count", async () => {
      const before = await summary();
      const { applicantId } = await exportedApplicant();
      expect((await summary()).exportiert).toBe(before.exportiert + 1);
      expect(ids(await list("exportiert"))).toContain(applicantId);

      await sendInitial(applicantId, "sent");

      const after = await summary();
      expect(after.exportiert).toBe(before.exportiert);
      expect(ids(await list("exportiert"))).not.toContain(applicantId);
      // Still visible in Geschickt and in the invitation history.
      expect(after.geschickt).toBe(before.geschickt + 1);
      expect(ids(await list("geschickt"))).toContain(applicantId);
      expect(after.einladungen).toBe(before.einladungen + 1);
      expect(ids(await list("einladungen"))).toContain(applicantId);
    });

    test("the underlying applicant export status and evidence are preserved", async () => {
      const { applicantId } = await exportedApplicant();
      const snapshot = async () =>
        (
          await dbPool.query(
            `select a.status as applicant_status,
                    (select count(*) from public.applicant_zvoove_export_attempts x where x.applicant_id = a.id and x.status = 'success' and x.scope = 'full') as confirmed,
                    (select count(*) from public.zvoove_links l where l.applicant_id = a.id) as links
               from public.applicants a where a.id = $1`,
            [applicantId],
          )
        ).rows[0];
      const before = await snapshot();
      await sendInitial(applicantId, "sent");
      expect(await snapshot()).toEqual(before);
    });

    test("a failed attempt stays in Exportiert, shows in Einladungen with its error, and a re-invitation works", async () => {
      const { applicantId } = await exportedApplicant();
      await sendInitial(applicantId, "failed");

      expect(ids(await list("exportiert"))).toContain(applicantId);
      expect(ids(await list("geschickt"))).not.toContain(applicantId);
      const failedRow = (await list("einladungen")).items.find((i) => i.applicant_id === applicantId)!;
      expect(failedRow).toMatchObject({ invitation_state: "failed", send_status: "failed", error_code: "test_error", origin: "manual", sent_at: null });

      // Authorized re-invitation: a new initial claim is possible and now moves the applicant on.
      await sendInitial(applicantId, "sent");
      expect(ids(await list("exportiert"))).not.toContain(applicantId);
      const rows = (await list("einladungen")).items.filter((i) => i.applicant_id === applicantId);
      expect(rows.map((r) => r.invitation_state).sort()).toEqual(["failed", "sent"]);
    });

    test("an unknown outcome is not an acceptance: still Exportiert until Office confirms delivery", async () => {
      const { applicantId } = await exportedApplicant();
      const c = await sendInitial(applicantId, "unknown");
      expect(ids(await list("exportiert"))).toContain(applicantId);
      const row = (await list("einladungen")).items.find((i) => i.applicant_id === applicantId)!;
      expect(row).toMatchObject({ invitation_state: "pending", send_status: "unknown", send_resolved: false });

      expectRpcSuccess(
        await client.rpc("office_resolve_belehrung_unknown_send", {
          p_applicant_id: applicantId,
          p_send_id: c.send_id,
          p_resolution: "delivered",
          p_office_user_id: officeUserId,
          p_office_branch: BRANCH,
        }),
      );
      expect(ids(await list("exportiert"))).not.toContain(applicantId);
      const resolved = (await list("einladungen")).items.find((i) => i.applicant_id === applicantId)!;
      expect(resolved).toMatchObject({ invitation_state: "sent", send_status: "sent", send_resolved: true });
    });

    test("a corrected email address revokes the invitation and returns the applicant to Exportiert; history stays", async () => {
      const { applicantId } = await exportedApplicant();
      await sendInitial(applicantId, "sent");
      expect(ids(await list("exportiert"))).not.toContain(applicantId);

      await enableLive();
      expectRpcSuccess(
        await client.rpc("office_correct_belehrung_email", {
          p_applicant_id: applicantId,
          p_new_email: `fix-${randomUUID()}@example.com`,
          p_office_user_id: officeUserId,
          p_office_branch: BRANCH,
          p_mode: "live",
        }),
      );
      expect(ids(await list("exportiert"))).toContain(applicantId);
      expect(ids(await list("geschickt"))).not.toContain(applicantId);
      const history = (await list("einladungen")).items.filter((i) => i.applicant_id === applicantId);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ invitation_state: "revoked" });
      expect(history[0].revoked_at).not.toBeNull();
    });

    test("an automatic invitation is labelled automatic", async () => {
      const { applicantId } = await exportedApplicant();
      const cycleId = randomUUID();
      await withReplica(async (q) => {
        await q(
          `insert into public.belehrung_cycles (id, applicant_id, cycle_number, origin, status, period_start)
           values ($1, $2, 1, 'initial', 'invited', '2026-11-18')`,
          [cycleId, applicantId],
        );
        await q(
          `insert into public.belehrung_invitations (cycle_id, status, trigger, sent_at, idempotency_key)
           values ($1, 'sent', 'automatic', now(), $2)`,
          [cycleId, `auto:${randomUUID()}`],
        );
      });
      const row = (await list("einladungen")).items.find((i) => i.applicant_id === applicantId)!;
      expect(row).toMatchObject({ origin: "automatic", invitation_state: "sent", send_status: null });
    });
  });

  // ------------------------------------------- summary / list consistency

  describe("summary and list agree", () => {
    test("every view's count equals its list total (including the three monitoring views)", async () => {
      const a = await exportedApplicant();
      await sendInitial(a.applicantId, "sent");
      const b = await exportedApplicant();
      await sendInitial(b.applicantId, "failed");
      const c = await exportedApplicant({ resourceType: "candidate" });
      await submittedWithOsh(c.applicantId);
      await exportedApplicant();

      const counts = await summary();
      for (const view of VIEWS) {
        const page = await list(view);
        expect(Number(page.total_count), view).toBe(counts[view]);
        expect(page.items.length, view).toBe(counts[view]);
      }
    });

    test("pagination: pages partition the result, the total is stable, a page past the end is empty", async () => {
      for (let i = 0; i < 3; i++) await exportedApplicant();
      const total = (await summary()).exportiert;
      expect(total).toBeGreaterThanOrEqual(3);

      const seen: string[] = [];
      for (let page = 1; page <= Math.ceil(total / 2); page++) {
        const result = await list("exportiert", BRANCH, page, 2);
        expect(Number(result.total_count)).toBe(total);
        expect(result.items.length).toBeLessThanOrEqual(2);
        seen.push(...ids(result));
      }
      expect(new Set(seen).size).toBe(total);
      expect(seen).toHaveLength(total);

      const beyond = await list("exportiert", BRANCH, Math.ceil(total / 2) + 5, 2);
      expect(beyond.items).toEqual([]);
      expect(Number(beyond.total_count)).toBe(total);
    });

    test("input validation: unknown view, page and page size fail with P0004", async () => {
      expectRpcError(await client.rpc("office_list_belehrungen", { p_view: "nope", p_page: 1, p_page_size: 25, p_office_branch: BRANCH }), "P0004");
      expectRpcError(await client.rpc("office_list_belehrungen", { p_view: "osh_fehler", p_page: 0, p_page_size: 25, p_office_branch: BRANCH }), "P0004");
      expectRpcError(await client.rpc("office_list_belehrungen", { p_view: "osh_fehler", p_page: 1, p_page_size: 101, p_office_branch: BRANCH }), "P0004");
      expectRpcError(await client.rpc("office_list_belehrungen", { p_view: "einladungen", p_page: 1, p_page_size: 25 }), "P0004");
      expectRpcError(await client.rpc("office_get_belehrungen_summary", {}), "P0004");
    });

    test("empty states: a branch with no applicants has zero counts and empty lists for every view", async () => {
      // This file is the only user of Stuttgart and removes its fixtures after each test.
      const counts = await summary();
      for (const view of VIEWS) {
        expect(counts[view], view).toBe(0);
        const page = await list(view);
        expect(page.items, view).toEqual([]);
        expect(Number(page.total_count), view).toBe(0);
      }
    });
  });

  // ------------------------------------------------- Wartet auf Mitarbeiter

  describe("Wartet auf Mitarbeiter", () => {
    test("lists a submitted applicant who is still a zvoove candidate, with date, trainings, OSH status and reason", async () => {
      const { applicantId } = await exportedApplicant({ resourceType: "candidate" });
      await submittedWithOsh(applicantId);
      const page = await list("wartet_auf_mitarbeiter");
      const row = page.items.find((i) => i.applicant_id === applicantId)!;
      expect(row).toBeDefined();
      expect(row.reason).toBe("candidate_not_converted");
      expect(row.completed_at).not.toBeNull();
      expect(row.trainings).toEqual([
        expect.objectContaining({ training: "folgebelehrung", status: "pending", valid_to: "2027-11-19" }),
        expect.objectContaining({ training: "sicherheit", status: "pending", valid_to: "2027-11-18" }),
      ]);
      // One row per applicant, counted per applicant.
      expect(page.items.filter((i) => i.applicant_id === applicantId)).toHaveLength(1);
    });

    test("an employee link without resolved resource id waits with its own reason", async () => {
      const { applicantId } = await exportedApplicant({ resourceType: "employee", resourceId: null });
      await submittedWithOsh(applicantId);
      const row = (await list("wartet_auf_mitarbeiter")).items.find((i) => i.applicant_id === applicantId)!;
      expect(row.reason).toBe("employee_not_resolved");
    });

    test("not listed: already an employee, no completed cycle, or records no longer pending", async () => {
      const employee = await exportedApplicant({ resourceType: "employee", resourceId: "100006887" });
      await submittedWithOsh(employee.applicantId);
      const notSubmitted = await exportedApplicant({ resourceType: "candidate" });
      const exported = await exportedApplicant({ resourceType: "candidate" });
      await submittedWithOsh(exported.applicantId, "exported");

      const listed = ids(await list("wartet_auf_mitarbeiter"));
      expect(listed).not.toContain(employee.applicantId);
      expect(listed).not.toContain(notSubmitted.applicantId);
      expect(listed).not.toContain(exported.applicantId);
    });
  });

  // ------------------------------------------------------------ OSH-Fehler

  describe("OSH-Fehler", () => {
    async function reasonsFor(applicantId: string): Promise<Record<string, string>> {
      const page = await list("osh_fehler");
      return Object.fromEntries(
        page.items.filter((i) => i.applicant_id === applicantId).map((i) => [i.training as string, i.reason as string]),
      );
    }

    test("a pending record without an approved mapping is 'mapping_missing' (actionable, nothing exported)", async () => {
      const { applicantId } = await exportedApplicant({ resourceType: "employee", resourceId: "100006887" });
      await submittedWithOsh(applicantId);
      expect(await reasonsFor(applicantId)).toEqual({ sicherheit: "mapping_missing", folgebelehrung: "mapping_missing" });
    });

    test("an approved mapping clears 'mapping_missing' for its training only", async () => {
      const { applicantId } = await exportedApplicant({ resourceType: "employee", resourceId: "100006887" });
      await submittedWithOsh(applicantId);
      await approveMapping("folgebelehrung", true);
      expect(await reasonsFor(applicantId)).toEqual({ sicherheit: "mapping_missing" });
      await approveMapping("sicherheit", true);
      expect(await reasonsFor(applicantId)).toEqual({});
    });

    test("a legacy mapping row without its approval event is 'mapping_invalid'", async () => {
      // The table constraint (approval required) is NOT VALID, so only a row from before it can lack the
      // approval. Reproduce that inside one transaction that always rolls back: the constraint is dropped,
      // the legacy row inserted and read, and the rollback restores everything.
      const { applicantId } = await exportedApplicant({ resourceType: "employee", resourceId: "100006887" });
      await submittedWithOsh(applicantId);
      await approveMapping("folgebelehrung", true);
      const conn = await dbPool.connect();
      try {
        await conn.query("begin");
        await conn.query("set local lock_timeout = '5s'");
        await conn.query("alter table public.belehrung_osh_mappings drop constraint belehrung_osh_mappings_approved");
        await conn.query(
          `insert into public.belehrung_osh_mappings (training, osh_type, osh_key, catalog_name, validated_by)
           values ('sicherheit', 'safety', '4', 'x', 'dashboard-test')`,
        );
        const { rows } = await conn.query(
          `select training, problem_reason from public.internal_belehrung_osh_monitor($1::public.branch_enum) where applicant_id = $2 order by training`,
          [BRANCH, applicantId],
        );
        expect(rows).toEqual([
          { training: "folgebelehrung", problem_reason: null },
          { training: "sicherheit", problem_reason: "mapping_invalid" },
        ]);
      } finally {
        await conn.query("rollback");
        conn.release();
      }
      const { rows } = await dbPool.query(
        `select convalidated from pg_constraint where conname = 'belehrung_osh_mappings_approved'`,
      );
      expect(rows).toHaveLength(1);
    });

    test("failed and reconciliation-required records are listed with status, error code and attempts; exported ones are not", async () => {
      await approveMapping("sicherheit", true);
      await approveMapping("folgebelehrung", true);
      const failed = await exportedApplicant({ resourceType: "employee", resourceId: "100006887" });
      await submittedWithOsh(failed.applicantId, "failed");
      const recon = await exportedApplicant({ resourceType: "employee", resourceId: "100006888" });
      await submittedWithOsh(recon.applicantId, "reconciliation_required");
      const done = await exportedApplicant({ resourceType: "employee", resourceId: "100006889" });
      await submittedWithOsh(done.applicantId, "exported");

      expect(await reasonsFor(failed.applicantId)).toEqual({ sicherheit: "export_failed", folgebelehrung: "export_failed" });
      expect(await reasonsFor(recon.applicantId)).toEqual({ sicherheit: "reconciliation_required", folgebelehrung: "reconciliation_required" });
      expect(await reasonsFor(done.applicantId)).toEqual({});
      const row = (await list("osh_fehler")).items.find((i) => i.applicant_id === failed.applicantId)!;
      expect(row).toMatchObject({ status: "failed", error_code: "preread_http_404", identity_mismatch: false });
    });

    test("block_reason is null while Package 3's column is absent and is shown once it exists, without changing rows or counts", async () => {
      await approveMapping("sicherheit", true);
      await approveMapping("folgebelehrung", true);
      const { applicantId } = await exportedApplicant({ resourceType: "employee", resourceId: "100006887" });
      await submittedWithOsh(applicantId, "failed");

      // The field is null here whether Package 3's column is absent (this monitor reads it through the row's
      // JSON form) or present but unset (once Package 3's migration is applied).
      const { rows: existedBefore } = await dbPool.query(
        `select 1 from information_schema.columns where table_schema = 'public' and table_name = 'belehrung_osh_exports' and column_name = 'block_reason'`,
      );
      const before = await list("osh_fehler");
      expect(before.items.find((i) => i.applicant_id === applicantId)!.block_reason).toBeNull();

      // Reproduce Package 3's column (a no-op once its migration is applied) inside a transaction that always rolls back.
      const conn = await dbPool.connect();
      try {
        await conn.query("begin");
        await conn.query("set local lock_timeout = '5s'");
        await conn.query("alter table public.belehrung_osh_exports add column if not exists block_reason text");
        // Package 3's migration pairs the reason with blocked_at (check block_pair): set both, as it does.
        await conn.query("alter table public.belehrung_osh_exports add column if not exists blocked_at timestamptz");
        await conn.query(
          `update public.belehrung_osh_exports set block_reason = 'identity_unverified', blocked_at = now() where applicant_id = $1 and training = 'sicherheit'`,
          [applicantId],
        );
        const { rows } = await conn.query(
          `select training, problem_reason, block_reason from public.internal_belehrung_osh_monitor($1::public.branch_enum) where applicant_id = $2 order by training`,
          [BRANCH, applicantId],
        );
        // The reason decorates the row; it neither adds nor removes one, and the problem reason is unchanged.
        expect(rows).toEqual([
          { training: "folgebelehrung", problem_reason: "export_failed", block_reason: null },
          // blocked wins over failed: one row, reported as blocked.
          { training: "sicherheit", problem_reason: "blocked", block_reason: "identity_unverified" },
        ]);
        const { rows: counts } = await conn.query(
          `select count_osh_fehler from public.internal_belehrung_dashboard_summary($1::public.branch_enum)`,
          [BRANCH],
        );
        // (Only the connection holding the transaction may read here: the API role would wait on its table lock.)
        const { rows: listed } = await conn.query(
          `select total_count from public.internal_belehrung_dashboard_list($1::public.branch_enum, 'osh_fehler', 1, 100)`,
          [BRANCH],
        );
        expect(Number(counts[0].count_osh_fehler)).toBe(Number(listed[0].total_count));
      } finally {
        await conn.query("rollback");
        conn.release();
      }
      const { rows: left } = await dbPool.query(
        `select 1 from information_schema.columns where table_schema = 'public' and table_name = 'belehrung_osh_exports' and column_name = 'block_reason'`,
      );
      // The transaction leaves no trace: the column exists afterwards only if it existed before.
      expect(left).toHaveLength(existedBefore.length);
    });

    test("a blocked export is listed once as 'blocked' (never as failed), counted, and not shown as waiting for the employee", async () => {
      await approveMapping("sicherheit", true);
      await approveMapping("folgebelehrung", true);
      const countBefore = (await summary(BRANCH)).osh_fehler;

      const pendingBlocked = await exportedApplicant({ resourceType: "employee", resourceId: "100006887" });
      await submittedWithOsh(pendingBlocked.applicantId, "pending");
      const failedBlocked = await exportedApplicant({ resourceType: "employee", resourceId: "100006888" });
      await submittedWithOsh(failedBlocked.applicantId, "failed");
      const candidateBlocked = await exportedApplicant({ resourceType: "candidate", resourceId: "100006889" });
      await submittedWithOsh(candidateBlocked.applicantId, "pending");
      const unblocked = await exportedApplicant({ resourceType: "employee", resourceId: "100006890" });
      await submittedWithOsh(unblocked.applicantId, "pending");
      const foreign = await exportedApplicant({ branch: OTHER_BRANCH, resourceType: "employee", resourceId: "100006891" });
      await submittedWithOsh(foreign.applicantId, "pending");

      type Row = { applicant_id: string; training: string; reason: string; block_reason: string | null; status: string };
      const conn = await dbPool.connect();
      try {
        await conn.query("begin");
        await conn.query("set local lock_timeout = '5s'");
        await conn.query("alter table public.belehrung_osh_exports add column if not exists block_reason text");
        // Package 3's migration pairs the reason with blocked_at (check block_pair): set both, as it does.
        await conn.query("alter table public.belehrung_osh_exports add column if not exists blocked_at timestamptz");
        await conn.query(
          `update public.belehrung_osh_exports set block_reason = case applicant_id
               when $1 then 'identity_unverified' when $2 then 'identity_mismatch' when $3 then 'identity_unresolvable' else 'identity_unverified' end,
               blocked_at = now()
           where (training = 'sicherheit' or applicant_id = $3) and applicant_id = any($4::uuid[])`,
          [pendingBlocked.applicantId, failedBlocked.applicantId, candidateBlocked.applicantId,
            [pendingBlocked.applicantId, failedBlocked.applicantId, candidateBlocked.applicantId, foreign.applicantId]],
        );
        const listed = async (branch: Branch, view: string) => {
          const { rows } = await conn.query(
            `select items, total_count from public.internal_belehrung_dashboard_list($1::public.branch_enum, $2, 1, 100)`,
            [branch, view],
          );
          return { items: rows[0].items as Record<string, unknown>[], total: Number(rows[0].total_count) };
        };
        const problems = await listed(BRANCH, "osh_fehler");
        const mine = (id: string) => (problems.items as unknown as Row[]).filter((r) => r.applicant_id === id);

        // pending + blocked: one 'blocked' row (the blocked training only), with its reason; the other training is not a problem.
        expect(mine(pendingBlocked.applicantId)).toEqual([
          expect.objectContaining({ training: "sicherheit", reason: "blocked", block_reason: "identity_unverified", status: "pending" }),
        ]);
        // failed + blocked: still ONE row for the record, reported as blocked; the unblocked failed training stays export_failed.
        expect(
          mine(failedBlocked.applicantId).map((r) => [r.training, r.reason, r.block_reason]).sort(),
        ).toEqual([
          ["folgebelehrung", "export_failed", null],
          ["sicherheit", "blocked", "identity_mismatch"],
        ]);
        // every record of a blocked candidate is a block, and the applicant is no longer "waiting for the employee".
        expect(mine(candidateBlocked.applicantId).map((r) => [r.training, r.reason, r.block_reason]).sort()).toEqual([
          ["folgebelehrung", "blocked", "identity_unresolvable"],
          ["sicherheit", "blocked", "identity_unresolvable"],
        ]);
        const waiting = await listed(BRANCH, "wartet_auf_mitarbeiter");
        expect(waiting.items.map((i) => i.applicant_id)).not.toContain(candidateBlocked.applicantId);
        // nothing blocked, nothing failed: not listed at all.
        expect(mine(unblocked.applicantId)).toHaveLength(0);

        // no duplicates, and the count is exactly the number of listed rows.
        const keys = (problems.items as unknown as Row[]).map((r) => `${r.applicant_id}/${r.training}`);
        expect(new Set(keys).size).toBe(keys.length);
        const { rows: counts } = await conn.query(
          `select count_osh_fehler, count_wartet_auf_mitarbeiter from public.internal_belehrung_dashboard_summary($1::public.branch_enum)`,
          [BRANCH],
        );
        expect(Number(counts[0].count_osh_fehler)).toBe(problems.total);
        // pending-blocked 1 + failed-blocked 2 (blocked + the other training failed) + candidate-blocked 2.
        expect(problems.total).toBe(countBefore + 5);
        expect(Number(counts[0].count_wartet_auf_mitarbeiter)).toBe(waiting.total);

        // branch isolation: the other branch sees only its own blocked row, never this branch's.
        const other = await listed(OTHER_BRANCH, "osh_fehler");
        const otherIds = (other.items as unknown as Row[]).map((r) => r.applicant_id);
        expect(otherIds).toContain(foreign.applicantId);
        expect(otherIds).not.toContain(pendingBlocked.applicantId);
        expect(otherIds).not.toContain(failedBlocked.applicantId);
        expect(otherIds).not.toContain(candidateBlocked.applicantId);
      } finally {
        await conn.query("rollback");
        conn.release();
      }
    });

    test("identity-related: a link changed after the last claim is flagged, whatever the status", async () => {
      await approveMapping("sicherheit", true);
      await approveMapping("folgebelehrung", true);
      const { applicantId } = await exportedApplicant({ resourceType: "employee", resourceId: "100006887" });
      await submittedWithOsh(applicantId, "failed");
      await dbPool.query(`update public.belehrung_osh_exports set zvoove_employee_id = '100006887' where applicant_id = $1`, [applicantId]);
      expect(await reasonsFor(applicantId)).toEqual({ sicherheit: "export_failed", folgebelehrung: "export_failed" });

      await dbPool.query(`update public.zvoove_links set zvoove_resource_id = '100009999' where applicant_id = $1`, [applicantId]);
      expect(await reasonsFor(applicantId)).toEqual({ sicherheit: "identity_changed", folgebelehrung: "identity_changed" });
      const row = (await list("osh_fehler")).items.find((i) => i.applicant_id === applicantId)!;
      expect(row.identity_mismatch).toBe(true);
    });
  });

  // ----------------------------------------------- branch isolation & authz

  describe("branch isolation", () => {
    test("another branch sees none of this branch's rows, in any view, and counts do not leak", async () => {
      const mine = await exportedApplicant();
      await sendInitial(mine.applicantId, "sent");
      const waiting = await exportedApplicant({ resourceType: "candidate" });
      await submittedWithOsh(waiting.applicantId);

      const otherCounts = await summary(OTHER_BRANCH);
      for (const view of VIEWS) {
        const page = await list(view, OTHER_BRANCH);
        expect(ids(page), view).not.toContain(mine.applicantId);
        expect(ids(page), view).not.toContain(waiting.applicantId);
        expect(Number(page.total_count), view).toBe(otherCounts[view]);
      }
    });

    test("Lohn sees exactly its own branch: same rows as Office of that branch, nothing of the other", async () => {
      const mine = await exportedApplicant();
      await sendInitial(mine.applicantId, "sent");
      const waiting = await exportedApplicant({ resourceType: "candidate" });
      await submittedWithOsh(waiting.applicantId);
      const foreign = await exportedApplicant({ branch: OTHER_BRANCH });

      for (const view of VIEWS) {
        const lohn = expectRpcSuccess(
          await client.rpc("lohn_list_belehrungen", { p_lohn_user_id: lohnUserId, p_view: view, p_page: 1, p_page_size: 100 }),
        ) as ListPage[];
        const office = await list(view, BRANCH);
        expect(ids(lohn[0], "applicant_id").sort(), view).toEqual(ids(office, "applicant_id").sort());
        expect(ids(lohn[0]), view).not.toContain(foreign.applicantId);
      }
      const [lohnCounts] = expectRpcSuccess(await client.rpc("lohn_get_belehrungen_summary", { p_lohn_user_id: lohnUserId })) as Array<Record<string, number | string>>;
      const officeCounts = await summary(BRANCH);
      expect(Number(lohnCounts.count_exportiert)).toBe(officeCounts.exportiert);
      expect(Number(lohnCounts.count_einladungen)).toBe(officeCounts.einladungen);
      expect(Number(lohnCounts.count_wartet_auf_mitarbeiter)).toBe(officeCounts.wartet_auf_mitarbeiter);
      expect(Number(lohnCounts.count_osh_fehler)).toBe(officeCounts.osh_fehler);

      const otherLohn = expectRpcSuccess(
        await client.rpc("lohn_list_belehrungen", { p_lohn_user_id: otherLohnUserId, p_view: "exportiert", p_page: 1, p_page_size: 100 }),
      ) as ListPage[];
      expect(ids(otherLohn[0])).toContain(foreign.applicantId);
      expect(ids(otherLohn[0])).not.toContain(mine.applicantId);
    });
  });

  describe("role authorization and read-only enforcement", () => {
    test("the Lohn RPCs fail closed (42501) for a non-Lohn id, an Office user id, a random id and null", async () => {
      for (const userId of [officeUserId, otherOfficeUserId, randomUUID(), null]) {
        expectRpcError(await client.rpc("lohn_get_belehrungen_summary", { p_lohn_user_id: userId }), "42501");
        expectRpcError(
          await client.rpc("lohn_list_belehrungen", { p_lohn_user_id: userId, p_view: "osh_fehler", p_page: 1, p_page_size: 25 }),
          "42501",
        );
      }
    });

    test("a Lohn caller cannot choose a branch: the RPCs have no branch parameter", async () => {
      const result = await client.rpc("lohn_list_belehrungen", {
        p_lohn_user_id: lohnUserId, p_view: "exportiert", p_page: 1, p_page_size: 25, p_office_branch: OTHER_BRANCH,
      });
      expect(result.error).not.toBeNull();
    });

    test("none of the new functions is executable by anon or authenticated, and the internal helpers by no API role", async () => {
      const { rows: [{ authenticated }] } = await dbPool.query(`select has_function_privilege('authenticated', 'public.lohn_list_belehrungen(uuid,text,integer,integer)', 'execute') as authenticated`);
      expect(authenticated).toBe(false);
      for (const [name, args] of [
        ["lohn_get_belehrungen_summary", { p_lohn_user_id: lohnUserId }],
        ["lohn_list_belehrungen", { p_lohn_user_id: lohnUserId, p_view: "einladungen", p_page: 1, p_page_size: 25 }],
        ["office_get_belehrungen_summary", { p_office_branch: BRANCH }],
        ["office_list_belehrungen", { p_view: "einladungen", p_page: 1, p_page_size: 25, p_office_branch: BRANCH }],
      ] as const) {
        const { error } = await anonClient.rpc(name, args);
        expect(error, name).not.toBeNull();
      }
      for (const name of [
        "internal_belehrung_dashboard_base", "internal_belehrung_osh_monitor",
        "internal_belehrung_dashboard_summary", "internal_belehrung_dashboard_list",
      ]) {
        const { rows } = await dbPool.query(
          `select has_function_privilege('service_role', p.oid, 'execute') as svc,
                  has_function_privilege('anon', p.oid, 'execute') as anon,
                  has_function_privilege('authenticated', p.oid, 'execute') as auth
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname = $1`,
          [name],
        );
        expect(rows, name).toHaveLength(1);
        expect(rows[0], name).toEqual({ svc: false, anon: false, auth: false });
      }
    });

    test("the Lohn RPCs write nothing: row counts of every Belehrungen table are unchanged by reads", async () => {
      const { applicantId } = await exportedApplicant();
      await sendInitial(applicantId, "sent");
      const tables = [
        "belehrung_cycles", "belehrung_invitations", "belehrung_invitation_sends", "belehrung_invitation_events",
        "belehrung_osh_exports", "belehrung_osh_mappings",
      ];
      const count = async () =>
        Promise.all(tables.map(async (t) => Number((await dbPool.query(`select count(*) from public.${t}`)).rows[0].count)));
      const before = await count();
      for (const view of VIEWS) {
        expectRpcSuccess(await client.rpc("lohn_list_belehrungen", { p_lohn_user_id: lohnUserId, p_view: view, p_page: 1, p_page_size: 25 }));
      }
      expectRpcSuccess(await client.rpc("lohn_get_belehrungen_summary", { p_lohn_user_id: lohnUserId }));
      expect(await count()).toEqual(before);
    });

    test("Lohn rows carry no email address, token or provider message id", async () => {
      const { applicantId } = await exportedApplicant();
      await sendInitial(applicantId, "sent");
      const [page] = expectRpcSuccess(
        await client.rpc("lohn_list_belehrungen", { p_lohn_user_id: lohnUserId, p_view: "einladungen", p_page: 1, p_page_size: 100 }),
      ) as ListPage[];
      const serialized = JSON.stringify(page.items);
      expect(serialized).not.toMatch(/@/);
      expect(serialized).not.toMatch(/msg_test|token|provider_message/);
    });
  });
});
