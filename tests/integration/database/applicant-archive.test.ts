import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// TASK3-PR3: archive state, restore, guards and active-view exclusion.
describe.skipIf(!hasIsolatedTestEnvironment)("applicant archive and restore", () => {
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

  /** A zvoove-imported applicant (real import RPCs), optionally submitted. */
  async function createImportedApplicant(options: { submitted?: boolean; firstActivityDaysAgo?: number } = {}) {
    counter += 1;
    const resourceId = `7${Date.now()}${counter}`;
    const inserted = await dbPool.query(
      "insert into public.zvoove_inbound_candidates (zvoove_resource_id, status, zvoove_office_id) values ($1, 'discovered', 100) returning id",
      [resourceId],
    );
    const inboundId = inserted.rows[0].id as string;
    inboundIds.push(inboundId);
    const claim = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId })) as { claim_token: string }[];
    const email = `archive-${Date.now()}-${randomUUID()}@example.invalid`;
    const imported = expectRpcSuccess(
      await client.rpc("zvoove_inbound_import_candidate", {
        p_inbound_candidate_id: inboundId,
        p_claim_token: claim[0].claim_token,
        p_personalnummer: resourceId,
        p_zvoove_resource_id: resourceId,
        p_zvoove_office_id: 100,
        p_first_name: "Archiv",
        p_last_name: "Testperson",
        p_email: email,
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
    if (options.submitted) {
      await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() where id = $1", [applicantId]);
    }
    return { applicantId, email, resourceId };
  }

  // Most tests only need "an archived applicant", which is an Office decision (manual). The automatic
  // source additionally needs a provably current export and is covered by the auto-archive suites.
  const archive = async (applicantId: string, source = "manual") =>
    (await dbPool.query("select public.internal_archive_applicant($1, $2, null) as r", [applicantId, source])).rows[0].r as string;

  const restore = (applicantId: string, userId = officeUserId, branch = "Mannheim") =>
    client.rpc("office_restore_applicant", { p_applicant_id: applicantId, p_office_user_id: userId, p_office_branch: branch });

  const restoreOk = async (applicantId: string) => (expectRpcSuccess(await restore(applicantId)) as { outcome: string }[])[0].outcome;

  const activeList = async (search: string, view = "active", branch = "Mannheim") =>
    (
      (expectRpcSuccess(
        await client.rpc("office_list_applicants", { p_search: search, p_office_branch: branch, p_operational_view: view }),
      ) as { items: { applicant_id: string }[] }[])[0].items
    ).map((i) => i.applicant_id);

  async function archiveList(search: string | null, branch = "Mannheim", outcome: string | null = null) {
    const row = (
      expectRpcSuccess(
        await client.rpc("office_list_archived_applicants", {
          p_search: search,
          p_operational_outcome: outcome,
          p_office_branch: branch,
        }),
      ) as { items: Record<string, unknown>[]; total_count: number }[]
    )[0];
    return row;
  }

  async function snapshot(applicantId: string) {
    const { rows } = await dbPool.query(
      `select
         (select to_jsonb(a) from public.applicants a where a.id = $1) as applicant,
         (select to_jsonb(p) from public.applicant_profiles p where p.applicant_id = $1) as profile,
         (select to_jsonb(w) from public.applicant_office_workflow w where w.applicant_id = $1) as workflow,
         (select coalesce(jsonb_agg(to_jsonb(d) order by d.id), '[]'::jsonb) from public.applicant_documents d where d.applicant_id = $1) as documents,
         (select coalesce(jsonb_agg(to_jsonb(h) order by h.id), '[]'::jsonb) from public.applicant_export_history h where h.applicant_id = $1) as export_history,
         (select coalesce(jsonb_agg(to_jsonb(x) order by x.id), '[]'::jsonb) from public.applicant_zvoove_export_attempts x where x.applicant_id = $1) as attempts,
         (select to_jsonb(l) from public.zvoove_links l where l.applicant_id = $1) as link`,
      [applicantId],
    );
    return rows[0];
  }

  test("archiving is idempotent, audited, and refused while an export is in flight or uncertain", async () => {
    const { applicantId } = await createImportedApplicant({ submitted: true });
    await dbPool.query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status) values ($1, 'p-1', 'pending')", [applicantId]);
    expect(await archive(applicantId, "auto_export")).toBe("export_in_flight");
    await dbPool.query("update public.applicant_zvoove_export_attempts set status = 'verification_failed', resolved_at = now() where applicant_id = $1", [applicantId]);
    expect(await archive(applicantId, "auto_export")).toBe("export_in_flight");
    await dbPool.query("update public.applicant_zvoove_export_attempts set status = 'success' where applicant_id = $1", [applicantId]);

    expect(await archive(applicantId, "auto_export")).toBe("archived");
    expect(await archive(applicantId, "auto_export")).toBe("already_archived");
    const events = await dbPool.query("select event_type, source from public.applicant_archive_events where applicant_id = $1", [applicantId]);
    expect(events.rows).toEqual([{ event_type: "archived", source: "auto_export" }]);
    expect((await dbPool.query("select public.internal_archive_applicant($1, 'auto_export', null) as r", [randomUUID()])).rows[0].r).toBe("not_found");
  });

  test("archiving changes visibility only: status, workflow, documents, export records and zvoove link are untouched", async () => {
    const { applicantId } = await createImportedApplicant({ submitted: true });
    await dbPool.query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, resolved_at) values ($1, 'p-1', 'success', now())", [applicantId]);
    await dbPool.query("insert into public.applicant_export_history (applicant_id, export_version, generated_filename) values ($1, 1, 'x.zip')", [applicantId]);
    const before = await snapshot(applicantId);
    expect(await archive(applicantId)).toBe("archived");
    expect(await snapshot(applicantId)).toEqual(before);
  });

  test("archived applicants leave the active and history lists and appear in the archive list with the required fields", async () => {
    const { applicantId, email, resourceId } = await createImportedApplicant({ submitted: true });
    await dbPool.query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, resolved_at) values ($1, 'p-1', 'success', '2026-11-18T10:00:00Z')", [applicantId]);
    expect(await activeList(email)).toContain(applicantId);
    await archive(applicantId);

    expect(await activeList(email)).not.toContain(applicantId);
    expect(await activeList(email, "history")).not.toContain(applicantId);

    const row = (await archiveList(email)).items.find((i) => i.applicant_id === applicantId)!;
    expect(row).toMatchObject({
      first_name: "Archiv",
      last_name: "Testperson",
      branch: "Mannheim",
      operational_outcome: "active",
      exported: true,
      archive_source: "manual",
      retention_status: "archived_waiting",
    });
    expect(new Date(row.exported_at as string).toISOString()).toBe("2026-11-18T10:00:00.000Z");
    const archivedAt = new Date(row.archived_at as string).getTime();
    expect(archivedAt).toBeGreaterThan(0);
    // The due date is the inactivity start plus 35 days (5 + 30), not the archive time plus 30 days.
    expect(new Date(row.retention_review_due_at as string).getTime() - new Date(row.inactive_since as string).getTime()).toBe(35 * 24 * 3600 * 1000);
    expect(row.personalnummer).toBe(resourceId);
  });

  test("archive list: search by name/email/personalnummer, outcome filter, pagination validation, branch isolation", async () => {
    const a = await createImportedApplicant({ submitted: true });
    const b = await createImportedApplicant({ submitted: true });
    expectRpcSuccess(
      await client.rpc("office_set_applicant_operational_outcome", {
        p_applicant_id: b.applicantId,
        p_outcome: "nicht_angetreten",
        p_reason: null,
        p_office_user_id: officeUserId,
        p_office_branch: "Mannheim",
      }),
    );
    await archive(a.applicantId);
    await archive(b.applicantId);

    const ids = async (search: string | null, outcome: string | null = null, branch = "Mannheim") =>
      (await archiveList(search, branch, outcome)).items.map((i) => i.applicant_id);
    expect(await ids(a.email)).toEqual([a.applicantId]);
    expect(await ids(a.resourceId)).toEqual([a.applicantId]);
    expect(await ids("Testperson", "nicht_angetreten")).toContain(b.applicantId);
    expect(await ids("Testperson", "nicht_angetreten")).not.toContain(a.applicantId);
    expect(await ids("Testperson", "active")).toContain(a.applicantId);
    expect(await ids(a.email, null, "Hannover")).toEqual([]);
    expectRpcError(await client.rpc("office_list_archived_applicants", { p_office_branch: "Mannheim", p_operational_outcome: "bogus" }), "P0004");
    expectRpcError(await client.rpc("office_list_archived_applicants", { p_office_branch: "Mannheim", p_page: 0 }), "P0004");
    expectRpcError(await client.rpc("office_list_archived_applicants", {}), "P0004");
  });

  test("restore: branch-authorized, idempotent, audited, and it changes nothing except the archive state", async () => {
    const { applicantId, email } = await createImportedApplicant({ submitted: true });
    await dbPool.query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, resolved_at) values ($1, 'p-1', 'success', now())", [applicantId]);
    await dbPool.query("insert into public.applicant_export_history (applicant_id, export_version, generated_filename) values ($1, 1, 'x.zip')", [applicantId]);
    await archive(applicantId);
    const before = await snapshot(applicantId);

    expectRpcError(await restore(applicantId, otherBranchUserId, "Hannover"), "P0002");
    expect((await archiveList(email)).items).toHaveLength(1); // still archived after the refused attempt

    expect(await restoreOk(applicantId)).toBe("restored");
    expect(await restoreOk(applicantId)).toBe("not_archived");

    expect(await snapshot(applicantId)).toEqual(before); // no reopen, no reset, no new export, no recreated documents
    expect(await activeList(email)).toContain(applicantId);
    expect((await archiveList(email)).items).toHaveLength(0);

    const events = await dbPool.query("select event_type, actor from public.applicant_archive_events where applicant_id = $1 order by created_at", [applicantId]);
    expect(events.rows).toEqual([
      { event_type: "archived", actor: null },
      { event_type: "restored", actor: officeUserId },
    ]);
    // An exported, restored applicant stays exported (not made 'unexported').
    const state = (
      expectRpcSuccess(await client.rpc("office_get_applicant_operational_states", { p_applicant_ids: [applicantId], p_office_branch: "Mannheim" })) as {
        can_mark_manuell_erledigt: boolean;
      }[]
    )[0];
    expect(state.can_mark_manuell_erledigt).toBe(false);
  });

  test("restoring an unknown / deleted applicant is refused (P0002)", async () => {
    expectRpcError(await restore(randomUUID()), "P0002");
  });

  test("a restored applicant that is archived again starts a NEW archive period; all periods stay auditable", async () => {
    const { applicantId } = await createImportedApplicant({ submitted: true });
    await archive(applicantId);
    const first = (await dbPool.query("select archived_at from public.applicant_archives where applicant_id = $1", [applicantId])).rows[0].archived_at as Date;
    await restoreOk(applicantId);
    await new Promise((r) => setTimeout(r, 20));
    await archive(applicantId, "manual");
    const second = (await dbPool.query("select archived_at from public.applicant_archives where applicant_id = $1", [applicantId])).rows[0].archived_at as Date;
    expect(second.getTime()).toBeGreaterThan(first.getTime());

    const events = await dbPool.query(
      "select event_type, period_archived_at from public.applicant_archive_events where applicant_id = $1 order by created_at, event_type",
      [applicantId],
    );
    expect(events.rows.map((e) => e.event_type).sort()).toEqual(["archived", "archived", "restored"]);
    expect(new Set(events.rows.map((e) => (e.period_archived_at as Date).getTime())).size).toBe(2);
  });

  test("archived applicants cannot get a new export (zvoove or XLSX); restore lifts that, without starting one", async () => {
    const { applicantId } = await createImportedApplicant({ submitted: true });
    await archive(applicantId);
    await expect(
      dbPool.query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer) values ($1, 'p-9')", [applicantId]),
    ).rejects.toMatchObject({ code: "P0003" });
    await expect(
      dbPool.query("insert into public.applicant_export_history (applicant_id, export_version, generated_filename) values ($1, 1, 'x.zip')", [applicantId]),
    ).rejects.toMatchObject({ code: "P0003" });

    await restoreOk(applicantId);
    expect((await dbPool.query("select 1 from public.applicant_zvoove_export_attempts where applicant_id = $1", [applicantId])).rowCount).toBe(0);
    expect((await dbPool.query("select 1 from public.applicant_export_history where applicant_id = $1", [applicantId])).rowCount).toBe(0);
    await dbPool.query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status) values ($1, 'p-9', 'failed')", [applicantId]);
  });

  test("archived applicants get no automatic reminders or invitations; restoring re-enables eligibility but sends nothing", async () => {
    const { applicantId, email } = await createImportedApplicant({ submitted: true });
    await dbPool.query("update public.applicants set submitted_at = now() - interval '30 hours' where id = $1", [applicantId]);
    const candidates = async () =>
      new Set(
        (expectRpcSuccess(await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "standard", p_effective_from: "2000-01-01T00:00:00Z" })) as { applicant_id: string }[]).map(
          (r) => r.applicant_id,
        ),
      );
    const claim = async () =>
      expectRpcSuccess(
        await client.rpc("claim_automatic_document_reminder", {
          p_applicant_id: applicantId,
          p_category: "standard",
          p_recipient_email: email,
          p_missing_document_types: ["passport"],
        }),
      ) as unknown[];
    expect((await candidates()).has(applicantId)).toBe(true);

    await archive(applicantId);
    expect((await candidates()).has(applicantId)).toBe(false);
    expect(await claim()).toHaveLength(0);

    await restoreOk(applicantId);
    expect((await dbPool.query("select 1 from public.applicant_document_reminders where applicant_id = $1", [applicantId])).rowCount).toBe(0);
    expect((await candidates()).has(applicantId)).toBe(true);
  });

  test("an archived applicant cannot be given an operational outcome until restored", async () => {
    const { applicantId } = await createImportedApplicant({ submitted: true });
    await archive(applicantId);
    const set = () =>
      client.rpc("office_set_applicant_operational_outcome", {
        p_applicant_id: applicantId,
        p_outcome: "nicht_angetreten",
        p_reason: null,
        p_office_user_id: officeUserId,
        p_office_branch: "Mannheim",
      });
    expect(((expectRpcSuccess(await set())) as { outcome: string }[])[0].outcome).toBe("not_eligible");
    await restoreOk(applicantId);
    expect(((expectRpcSuccess(await set())) as { outcome: string }[])[0].outcome).toBe("set");
  });

  test("dashboard 'Zuletzt exportiert' excludes archived applicants", async () => {
    const { applicantId } = await createImportedApplicant({ submitted: true });
    await dbPool.query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, resolved_at) values ($1, 'p-1', 'success', '2099-03-01T10:00:00Z')", [applicantId]);
    const summary = async () =>
      (
        expectRpcSuccess(await client.rpc("office_get_dashboard_summary", { p_office_branch: "Mannheim" })) as {
          exported_applicants: { applicant_id: string }[];
        }[]
      )[0].exported_applicants.map((i) => i.applicant_id);
    expect(await summary()).toContain(applicantId);
    await archive(applicantId);
    expect(await summary()).not.toContain(applicantId);
    await restoreOk(applicantId);
    expect(await summary()).toContain(applicantId);
  });

  test("no API role can write archive tables or call the internal archive function; restore is service-role only", async () => {
    const { rows } = await dbPool.query(
      `select
         has_function_privilege('anon', 'public.office_restore_applicant(uuid,uuid,public.branch_enum)', 'execute') as a,
         has_function_privilege('authenticated', 'public.office_restore_applicant(uuid,uuid,public.branch_enum)', 'execute') as b,
         has_function_privilege('service_role', 'public.office_restore_applicant(uuid,uuid,public.branch_enum)', 'execute') as c,
         has_function_privilege('service_role', 'public.internal_archive_applicant(uuid,text,uuid,text,timestamp with time zone)', 'execute') as d,
         has_function_privilege('authenticated', 'public.internal_archive_applicant(uuid,text,uuid,text,timestamp with time zone)', 'execute') as e,
         has_table_privilege('service_role', 'public.applicant_archives', 'insert') as f,
         has_table_privilege('authenticated', 'public.applicant_archives', 'delete') as g`,
    );
    expect(rows[0]).toEqual({ a: false, b: false, c: true, d: false, e: false, f: false, g: false });
  });
});
