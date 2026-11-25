import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type Outcome = "nicht_angetreten" | "manuell_erledigt";

// TASK3-PR1: post-submission "Nicht angetreten" and "Manuell erledigt".
// Pure database tests; no email is sent (claims are exercised at RPC level).
describe.skipIf(!hasIsolatedTestEnvironment)("applicant operational outcomes", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const officeEmail = generateSyntheticOfficeEmail();
  const otherEmail = generateSyntheticOfficeEmail();
  let officeUserId: string;
  let otherBranchUserId: string;
  const inboundIds: string[] = [];
  const applicantIds: string[] = [];
  let counter = 0;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    otherBranchUserId = (await ensureTestOfficeUser(client, { email: otherEmail, password: "Test-Password-1!", branch: "Hannover" })).userId;
  });

  afterEach(async () => {
    if (inboundIds.length > 0) {
      await dbPool.query("delete from public.zvoove_inbound_candidates where id = any($1::uuid[])", [inboundIds]);
      inboundIds.length = 0;
    }
    if (applicantIds.length > 0) {
      await dbPool.query("delete from public.applicants where id = any($1::uuid[])", [applicantIds]);
      applicantIds.length = 0;
    }
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestOfficeUser(client, otherEmail);
    await dbPool.end();
  });

  /** An applicant imported through the real zvoove import RPCs (in progress). */
  async function createImportedApplicant(options: { submitted?: boolean; firstActivityDaysAgo?: number } = {}) {
    counter += 1;
    const resourceId = `9${Date.now()}${counter}`;
    const inserted = await dbPool.query(
      "insert into public.zvoove_inbound_candidates (zvoove_resource_id, status, zvoove_office_id) values ($1, 'discovered', 100) returning id",
      [resourceId],
    );
    const inboundId = inserted.rows[0].id as string;
    inboundIds.push(inboundId);
    const claim = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId })) as { claim_token: string }[];
    const imported = expectRpcSuccess(
      await client.rpc("zvoove_inbound_import_candidate", {
        p_inbound_candidate_id: inboundId,
        p_claim_token: claim[0].claim_token,
        p_personalnummer: resourceId,
        p_zvoove_resource_id: resourceId,
        p_zvoove_office_id: 100,
        p_first_name: "Outcome",
        p_last_name: "Testperson",
        p_email: `outcome-${Date.now()}-${randomUUID()}@example.invalid`,
        p_phone: null,
        p_resume_token_hash: createHash("sha256").update(randomUUID()).digest("hex"),
        p_personalnummer_source: "candidate_id",
      }),
    ) as { applicant_id: string }[];
    const applicantId = imported[0].applicant_id;
    applicantIds.push(applicantId);
    if (options.firstActivityDaysAgo !== undefined) {
      await dbPool.query(
        "update public.applicants set first_activity_at = now() - make_interval(days => $2), last_activity_at = now() - make_interval(days => $2) where id = $1",
        [applicantId, options.firstActivityDaysAgo],
      );
    }
    if (options.submitted) await submit(applicantId);
    return { applicantId, inboundId, email: (await dbPool.query("select email from public.applicants where id = $1", [applicantId])).rows[0].email as string };
  }

  async function submit(applicantId: string) {
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() where id = $1", [applicantId]);
  }

  /** A non-zvoove applicant (no inbound candidate row). */
  async function createNativeApplicant() {
    const { createSyntheticApplicant, saveValidPersonalData } = await import("../../helpers/applicant-fixtures");
    const { applicantId } = await createSyntheticApplicant(client);
    applicantIds.push(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" }));
    return applicantId;
  }

  const setOutcome = (applicantId: string, outcome: Outcome, reason: string | null = null, userId = officeUserId, branch = "Mannheim") =>
    client.rpc("office_set_applicant_operational_outcome", {
      p_applicant_id: applicantId,
      p_outcome: outcome,
      p_reason: reason,
      p_office_user_id: userId,
      p_office_branch: branch,
    });

  async function result(applicantId: string, outcome: Outcome, reason: string | null = null) {
    return (expectRpcSuccess(await setOutcome(applicantId, outcome, reason)) as { outcome: string }[])[0].outcome;
  }

  async function addAttempt(applicantId: string, status: string, createdAt = "now()") {
    await dbPool.query(
      `insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, created_at)
       values ($1, 'p-1', $2, ${createdAt})`,
      [applicantId, status],
    );
  }

  async function states(applicantId: string, branch = "Mannheim") {
    const rows = expectRpcSuccess(
      await client.rpc("office_get_applicant_operational_states", { p_applicant_ids: [applicantId], p_office_branch: branch }),
    ) as { operational_outcome: string; can_mark_nicht_angetreten: boolean; can_mark_manuell_erledigt: boolean }[];
    return rows[0];
  }

  describe("Nicht angetreten (after submission)", () => {
    test("not eligible before submission; eligible after; row, actor, reason and audit event are stored", async () => {
      const { applicantId } = await createImportedApplicant();
      expect(await result(applicantId, "nicht_angetreten")).toBe("not_eligible");
      expect((await states(applicantId)).can_mark_nicht_angetreten).toBe(false);

      await submit(applicantId);
      expect((await states(applicantId)).can_mark_nicht_angetreten).toBe(true);
      expect(await result(applicantId, "nicht_angetreten", "  krank  ")).toBe("set");

      const { rows } = await dbPool.query("select outcome, reason, decided_by, decided_at from public.applicant_operational_outcomes where applicant_id = $1", [applicantId]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ outcome: "nicht_angetreten", reason: "krank", decided_by: officeUserId });
      expect(rows[0].decided_at).toBeInstanceOf(Date);
      const events = await dbPool.query("select event_type, outcome, actor from public.applicant_operational_events where applicant_id = $1", [applicantId]);
      expect(events.rows).toEqual([{ event_type: "outcome_set", outcome: "nicht_angetreten", actor: officeUserId }]);
    });

    test("is idempotent and a different outcome conflicts", async () => {
      const { applicantId } = await createImportedApplicant({ submitted: true });
      expect(await result(applicantId, "nicht_angetreten")).toBe("set");
      expect(await result(applicantId, "nicht_angetreten")).toBe("already_set");
      expect(await result(applicantId, "manuell_erledigt")).toBe("outcome_conflict");
      const events = await dbPool.query("select 1 from public.applicant_operational_events where applicant_id = $1", [applicantId]);
      expect(events.rowCount).toBe(1);
    });

    test("is also allowed after a successful direct zvoove export and changes no export record or status", async () => {
      const { applicantId } = await createImportedApplicant({ submitted: true });
      await addAttempt(applicantId, "success");
      const before = (await dbPool.query("select to_jsonb(a) as a from public.applicant_zvoove_export_attempts a where applicant_id = $1", [applicantId])).rows;
      const statusBefore = (await dbPool.query("select status from public.applicants where id = $1", [applicantId])).rows[0].status;

      expect(await result(applicantId, "nicht_angetreten")).toBe("set");

      expect((await dbPool.query("select to_jsonb(a) as a from public.applicant_zvoove_export_attempts a where applicant_id = $1", [applicantId])).rows).toEqual(before);
      expect((await dbPool.query("select status from public.applicants where id = $1", [applicantId])).rows[0].status).toBe(statusBefore);
    });

    test("is allowed for a non-zvoove applicant after submission", async () => {
      const applicantId = await createNativeApplicant();
      await submit(applicantId);
      expect(await result(applicantId, "nicht_angetreten")).toBe("set");
    });

    test("an unresolved direct zvoove export blocks it", async () => {
      const { applicantId } = await createImportedApplicant({ submitted: true });
      await addAttempt(applicantId, "pending");
      expect(await result(applicantId, "nicht_angetreten")).toBe("export_in_flight");
    });

    test("another branch gets P0002; invalid outcome gets P0004; nothing is written", async () => {
      const { applicantId } = await createImportedApplicant({ submitted: true });
      expectRpcError(await setOutcome(applicantId, "nicht_angetreten", null, otherBranchUserId, "Hannover"), "P0002");
      expectRpcError(await setOutcome(applicantId, "erledigt" as Outcome), "P0004");
      const { rowCount } = await dbPool.query("select 1 from public.applicant_operational_outcomes where applicant_id = $1", [applicantId]);
      expect(rowCount).toBe(0);
    });
  });

  describe("Manuell erledigt", () => {
    test("only for zvoove-imported applicants; works without submission", async () => {
      const native = await createNativeApplicant();
      expect(await result(native, "manuell_erledigt")).toBe("not_eligible");
      expect((await states(native)).can_mark_manuell_erledigt).toBe(false);

      const { applicantId } = await createImportedApplicant();
      expect((await states(applicantId)).can_mark_manuell_erledigt).toBe(true);
      expect(await result(applicantId, "manuell_erledigt")).toBe("set");
      const status = (await dbPool.query("select status from public.applicants where id = $1", [applicantId])).rows[0].status;
      expect(status).toBe("in_progress"); // original onboarding state preserved
    });

    test.each(["success", "already_current"])("a successful direct zvoove export (%s) makes it unavailable", async (status) => {
      const { applicantId } = await createImportedApplicant({ submitted: true });
      await addAttempt(applicantId, status);
      expect((await states(applicantId)).can_mark_manuell_erledigt).toBe(false);
      expect(await result(applicantId, "manuell_erledigt")).toBe("not_eligible");
    });

    test("a pending direct zvoove export blocks it", async () => {
      const { applicantId } = await createImportedApplicant({ submitted: true });
      await addAttempt(applicantId, "pending");
      expect((await states(applicantId)).can_mark_manuell_erledigt).toBe(false);
      expect(await result(applicantId, "manuell_erledigt")).toBe("export_in_flight");
    });

    test("an uncertain (verification_failed) attempt blocks until a later attempt succeeds", async () => {
      const { applicantId } = await createImportedApplicant({ submitted: true });
      await addAttempt(applicantId, "verification_failed", "now() - interval '1 hour'");
      expect(await result(applicantId, "manuell_erledigt")).toBe("export_in_flight");
      await addAttempt(applicantId, "success"); // resolved, but a successful export now exists
      expect(await result(applicantId, "manuell_erledigt")).toBe("not_eligible");
    });

    test("a failed direct attempt does not block", async () => {
      const { applicantId } = await createImportedApplicant({ submitted: true });
      await addAttempt(applicantId, "failed");
      expect(await result(applicantId, "manuell_erledigt")).toBe("set");
    });

    test("XLSX export history and workflow status 'exported' do NOT affect eligibility", async () => {
      const { applicantId } = await createImportedApplicant({ submitted: true });
      await dbPool.query(
        "insert into public.applicant_export_history (applicant_id, export_version, generated_filename) values ($1, 1, 'x.zip')",
        [applicantId],
      );
      expect((await states(applicantId)).can_mark_manuell_erledigt).toBe(true);
      expect(await result(applicantId, "manuell_erledigt")).toBe("set");
      // history row untouched
      const { rowCount } = await dbPool.query("select 1 from public.applicant_export_history where applicant_id = $1", [applicantId]);
      expect(rowCount).toBe(1);
    });
  });

  describe("export guard (direct zvoove and XLSX)", () => {
    test("no new zvoove export attempt and no new XLSX export record after an outcome (P0003); history is unchanged", async () => {
      const { applicantId } = await createImportedApplicant({ submitted: true });
      await dbPool.query(
        "insert into public.applicant_export_history (applicant_id, export_version, generated_filename) values ($1, 1, 'before.zip')",
        [applicantId],
      );
      const historyBefore = (await dbPool.query("select to_jsonb(h) as h from public.applicant_export_history h where applicant_id = $1", [applicantId])).rows;
      expect(await result(applicantId, "nicht_angetreten")).toBe("set");
      await expect(
        dbPool.query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer) values ($1, 'p-9')", [applicantId]),
      ).rejects.toMatchObject({ code: "P0003" });
      await expect(
        dbPool.query("insert into public.applicant_export_history (applicant_id, export_version, generated_filename) values ($1, 2, 'after.zip')", [applicantId]),
      ).rejects.toMatchObject({ code: "P0003" });
      expect((await dbPool.query("select to_jsonb(h) as h from public.applicant_export_history h where applicant_id = $1", [applicantId])).rows).toEqual(historyBefore);
    });

    test("the XLSX export RPC itself refuses an export_ready applicant that has an outcome", async () => {
      const { applicantId } = await createImportedApplicant({ submitted: true });
      await dbPool.query("insert into public.applicant_office_workflow (applicant_id, status) values ($1, 'export_ready') on conflict (applicant_id) do update set status = 'export_ready'", [applicantId]);
      expect(await result(applicantId, "nicht_angetreten")).toBe("set");
      expectRpcError(
        await client.rpc("office_record_applicant_export", {
          p_applicant_id: applicantId,
          p_office_user_id: officeUserId,
          p_generated_filename: "x.zip",
          p_office_branch: "Mannheim",
        }),
        "P0003",
      );
      const { rowCount } = await dbPool.query("select 1 from public.applicant_export_history where applicant_id = $1", [applicantId]);
      expect(rowCount).toBe(0);
    });

    test("an XLSX export racing the setter waits for it and is then refused", async () => {
      const { applicantId } = await createImportedApplicant({ submitted: true });
      const setter = await dbPool.connect();
      const exporter = await dbPool.connect();
      try {
        await setter.query("begin");
        await setter.query("select * from public.office_set_applicant_operational_outcome($1, 'nicht_angetreten', null, $2, 'Mannheim')", [applicantId, officeUserId]);
        let settled = false;
        const attempt = exporter
          .query("insert into public.applicant_export_history (applicant_id, export_version, generated_filename) values ($1, 1, 'r.zip')", [applicantId])
          .then(() => "inserted", (e: { code?: string }) => e.code)
          .finally(() => {
            settled = true;
          });
        await new Promise((r) => setTimeout(r, 400));
        expect(settled).toBe(false);
        await setter.query("commit");
        expect(await attempt).toBe("P0003");
      } finally {
        await setter.query("rollback").catch(() => undefined);
        setter.release();
        exporter.release();
      }
    });

    test("an attempt racing the setter waits for it and is then refused", async () => {
      const { applicantId } = await createImportedApplicant({ submitted: true });
      const setter = await dbPool.connect();
      const exporter = await dbPool.connect();
      try {
        await setter.query("begin");
        await setter.query("select * from public.office_set_applicant_operational_outcome($1, 'nicht_angetreten', null, $2, 'Mannheim')", [applicantId, officeUserId]);

        let settled = false;
        const attempt = exporter
          .query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer) values ($1, 'p-2')", [applicantId])
          .then(() => "inserted", (e: { code?: string }) => e.code)
          .finally(() => {
            settled = true;
          });
        await new Promise((r) => setTimeout(r, 400));
        expect(settled).toBe(false);
        await setter.query("commit");
        expect(await attempt).toBe("P0003");
      } finally {
        await setter.query("rollback").catch(() => undefined);
        setter.release();
        exporter.release();
      }
    });

    test("an in-flight attempt committed first makes the setter refuse", async () => {
      const { applicantId } = await createImportedApplicant({ submitted: true });
      await addAttempt(applicantId, "pending");
      expect(await result(applicantId, "nicht_angetreten")).toBe("export_in_flight");
      expect(await result(applicantId, "manuell_erledigt")).toBe("export_in_flight");
    });
  });

  describe("communication guards", () => {
    async function reminderCandidates(category: string) {
      const rows = expectRpcSuccess(await client.rpc("internal_list_automatic_reminder_candidates", { p_category: category, p_effective_from: "2000-01-01T00:00:00Z" })) as { applicant_id: string }[];
      return new Set(rows.map((r) => r.applicant_id));
    }

    test("excluded from automatic reminder candidates (both categories) and no reminder can be claimed", async () => {
      const { applicantId, email } = await createImportedApplicant({ submitted: true });
      await dbPool.query("update public.applicants set submitted_at = now() - interval '30 hours' where id = $1", [applicantId]);
      expect((await reminderCandidates("standard")).has(applicantId)).toBe(true);

      expect(await result(applicantId, "manuell_erledigt")).toBe("set");

      for (const category of ["standard", "infection_protection"]) {
        expect((await reminderCandidates(category)).has(applicantId)).toBe(false);
      }
      const claim = expectRpcSuccess(
        await client.rpc("claim_automatic_document_reminder", {
          p_applicant_id: applicantId,
          p_category: "standard",
          p_recipient_email: email,
          p_missing_document_types: ["passport"],
        }),
      ) as unknown[];
      expect(claim).toHaveLength(0);
    });

    async function pendingInvitation(inboundId: string, applicantId: string) {
      const { rows } = await dbPool.query(
        `insert into public.applicant_invitations (zvoove_inbound_candidate_id, applicant_id, status)
         values ($1, $2, 'pending')
         on conflict (zvoove_inbound_candidate_id)
         do update set status = 'pending', claim_token = null, claimed_at = null, sent_at = null, attempt_count = 0
         returning id`,
        [inboundId, applicantId],
      );
      return rows[0].id as string;
    }

    test("an already queued (pending) invitation can no longer be claimed", async () => {
      const { applicantId, inboundId } = await createImportedApplicant();
      const invitationId = await pendingInvitation(inboundId, applicantId);
      await result(applicantId, "manuell_erledigt");
      expect(expectRpcSuccess(await client.rpc("claim_zvoove_invitation", { p_id: invitationId })) as unknown[]).toHaveLength(0);
    });

    test("an outcome set between claim and send is caught by the pre-send ownership check", async () => {
      const { applicantId, inboundId } = await createImportedApplicant();
      const invitationId = await pendingInvitation(inboundId, applicantId);
      const claimed = expectRpcSuccess(await client.rpc("claim_zvoove_invitation", { p_id: invitationId })) as { claim_token: string }[];
      const attempt = expectRpcSuccess(
        await client.rpc("create_zvoove_invitation_attempt", {
          p_invitation_id: invitationId,
          p_claim_token: claimed[0].claim_token,
          p_token_hash: createHash("sha256").update(randomUUID()).digest("hex"),
          p_expires_at: new Date(Date.now() + 3600_000).toISOString(),
        }),
      ) as { attempt_id: string }[];
      const verify = async () =>
        (
          expectRpcSuccess(
            await client.rpc("verify_zvoove_invitation_attempt_ownership", {
              p_invitation_id: invitationId,
              p_claim_token: claimed[0].claim_token,
              p_attempt_id: attempt[0].attempt_id,
            }),
          ) as { owned: boolean; eligible: boolean }[]
        )[0];
      expect(await verify()).toEqual({ owned: true, eligible: true });
      await result(applicantId, "manuell_erledigt");
      expect(await verify()).toEqual({ owned: true, eligible: false });
    });

    test("the deliberate manual Office invitation reminder stays available; history rows are preserved", async () => {
      const { applicantId, inboundId } = await createImportedApplicant();
      await pendingInvitation(inboundId, applicantId);
      await dbPool.query("update public.applicant_invitations set status = 'sent', sent_at = now() - interval '1 day', attempt_count = 1 where applicant_id = $1", [applicantId]);
      await result(applicantId, "manuell_erledigt");
      const claim = (
        expectRpcSuccess(
          await client.rpc("office_claim_invitation_reminder", {
            p_inbound_candidate_id: inboundId,
            p_office_user_id: officeUserId,
            p_office_branch: "Mannheim",
            p_token_hash: createHash("sha256").update(randomUUID()).digest("hex"),
            p_fresh_expires_at: new Date(Date.now() + 3600_000).toISOString(),
          }),
        ) as { outcome: string }[]
      )[0];
      expect(claim.outcome).toBe("claimed");
      const { rowCount } = await dbPool.query("select 1 from public.applicant_invitations where applicant_id = $1 and status = 'sent'", [applicantId]);
      expect(rowCount).toBe(1);
    });

    test("reconcile creates no invitation for an applicant with an outcome", async () => {
      const { applicantId, inboundId } = await createImportedApplicant();
      await result(applicantId, "manuell_erledigt");
      await dbPool.query("delete from public.applicant_invitations where zvoove_inbound_candidate_id = $1", [inboundId]);
      for (let attempt = 0; ; attempt += 1) {
        const r = await client.rpc("zvoove_invitation_reconcile");
        if (!r.error) break;
        if (!["40P01", "23503"].includes(r.error.code ?? "") || attempt >= 4) throw new Error(r.error.code);
        await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
      }
      const { rowCount } = await dbPool.query("select 1 from public.applicant_invitations where zvoove_inbound_candidate_id = $1", [inboundId]);
      expect(rowCount).toBe(0);
    });
  });

  describe("active lists and history", () => {
    const list = async (view: "active" | "history", search: string, branch = "Mannheim") =>
      (
        (expectRpcSuccess(
          await client.rpc("office_list_applicants", { p_search: search, p_office_branch: branch, p_operational_view: view }),
        ) as { items: { applicant_id: string }[] }[])[0].items
      ).map((i) => i.applicant_id);

    test("applicants with an outcome leave the active list and the dashboard and appear in history only", async () => {
      const { applicantId, email } = await createImportedApplicant({ submitted: true });
      expect(await list("active", email)).toContain(applicantId);
      expect(await list("history", email)).not.toContain(applicantId);

      await result(applicantId, "nicht_angetreten");

      expect(await list("active", email)).not.toContain(applicantId);
      expect(await list("history", email)).toContain(applicantId);
      expect(await list("history", email, "Hannover")).not.toContain(applicantId);

      const dashboard = (
        expectRpcSuccess(await client.rpc("office_get_dashboard_summary", { p_office_branch: "Mannheim" })) as { recently_submitted: { applicant_id: string }[] }[]
      )[0];
      expect(dashboard.recently_submitted.map((r) => r.applicant_id)).not.toContain(applicantId);
    });

    test("the list rejects an unsupported view", async () => {
      expectRpcError(await client.rpc("office_list_applicants", { p_office_branch: "Mannheim", p_operational_view: "all" }), "P0004");
    });
  });

  test("no client role can write or call the setter directly", async () => {
    const { applicantId } = await createImportedApplicant({ submitted: true });
    const anon = await dbPool.query("select has_function_privilege('anon', 'public.office_set_applicant_operational_outcome(uuid,text,text,uuid,public.branch_enum)', 'execute') as a, has_function_privilege('authenticated', 'public.office_set_applicant_operational_outcome(uuid,text,text,uuid,public.branch_enum)', 'execute') as b, has_table_privilege('service_role', 'public.applicant_operational_outcomes', 'insert') as c, has_table_privilege('authenticated', 'public.applicant_operational_outcomes', 'insert') as d");
    expect(anon.rows[0]).toEqual({ a: false, b: false, c: false, d: false });
    expect(applicantId).toBeTruthy();
  });
});
