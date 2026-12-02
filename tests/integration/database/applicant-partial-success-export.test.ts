import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { expectRpcSuccess } from "../../helpers/rpc";
import { markLohnCompleted, openLohnArchiveRuleWindow, setLohnArchiveRuleEffectiveAt } from "../../helpers/lohn-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type Doc = { id: "A" | "B"; status: "success" | "failed" | "reconciliation_required"; manual?: boolean; at?: string };
type Attempt = {
  status: string;
  scope?: "full" | "documents_only";
  at: string;
  resolved?: boolean;
  /** zvoove export context (resource id); default is the applicant's one target */
  target?: string;
  /** per-document export evidence recorded by this attempt */
  docs?: Doc[];
};

// Unresolved partial_success handling. Years are far in the future (2200) so the dashboard assertions are
// independent of other files' data, and the due check uses a clock in 2300.
const T = (day: number) => `2200-03-${String(day).padStart(2, "0")}T10:00:00Z`;
const NOW = "2300-01-01T12:00:00Z";

describe.skipIf(!hasIsolatedTestEnvironment)("partial_success export attempts", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const officeEmail = generateSyntheticOfficeEmail();
  let officeUserId: string;
  const inboundIds: string[] = [];
  const applicantIds: string[] = [];
  let counter = 0;

  let originalRuleDate = "";

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    originalRuleDate = await openLohnArchiveRuleWindow(dbPool);
  });

  afterEach(async () => {
    await dbPool.query("update public.applicant_lifecycle_settings set value = 'false' where key = 'auto_archive_enabled'");
    if (applicantIds.length > 0) {
      await dbPool.query(
        `delete from public.applicant_zvoove_document_exports
         where export_attempt_id in (select id from public.applicant_zvoove_export_attempts where applicant_id = any($1::uuid[]))`,
        [applicantIds],
      );
    }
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
    await setLohnArchiveRuleEffectiveAt(dbPool, originalRuleDate);
    await deleteTestOfficeUser(client, officeEmail);
    await dbPool.end();
  });

  /** A submitted, zvoove-imported applicant with the given attempt history. */
  async function seed(attempts: Attempt[]): Promise<string> {
    counter += 1;
    const resourceId = `6${Date.now()}${counter}`;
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
        p_first_name: "Partial",
        p_last_name: "Testperson",
        p_email: `partial-${Date.now()}-${randomUUID()}@example.invalid`,
        p_phone: null,
        p_resume_token_hash: createHash("sha256").update(randomUUID()).digest("hex"),
        p_personalnummer_source: "candidate_id",
      }),
    ) as { applicant_id: string }[];
    const applicantId = imported[0].applicant_id;
    applicantIds.push(applicantId);
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() where id = $1", [applicantId]);
    const documents = new Map<string, string>();
    const documentId = async (key: "A" | "B") => {
      if (!documents.has(key)) {
        const doc = await dbPool.query(
          `insert into public.applicant_documents (applicant_id, document_type, storage_path, original_filename, mime_type, file_size)
           values ($1, 'passport', $2, 'x.pdf', 'application/pdf', 10) returning id`,
          [applicantId, `partial-test/${randomUUID()}.pdf`],
        );
        documents.set(key, doc.rows[0].id as string);
      }
      return documents.get(key)!;
    };
    for (const a of attempts) {
      const target = a.target ?? "300000001";
      const resolvedAt = a.status === "pending" || a.resolved === false ? null : a.at;
      const inserted = await dbPool.query(
        `insert into public.applicant_zvoove_export_attempts
           (applicant_id, personalnummer, status, scope, resolved_at, created_at, resolved_resource_type, resolved_zvoove_resource_id)
         values ($1, 'p-1', $2, $3, $4, $5, 'candidate', $6) returning id`,
        [applicantId, a.status, a.scope ?? "full", resolvedAt, a.at, target],
      );
      for (const d of a.docs ?? []) {
        await dbPool.query(
          `insert into public.applicant_zvoove_document_exports
             (export_attempt_id, applicant_document_id, sha256_checksum, resolved_resource_type, resolved_resource_id, document_route,
              status, resolved_at, created_at, reconciliation_resolved_at, reconciliation_note)
           values ($1, $2, repeat('a', 64), 'candidate', $3, 'GB', $4, $5, $5,
                   case when $6::boolean then $5::timestamptz end, case when $6::boolean then 'manual' end)`,
          [inserted.rows[0].id, await documentId(d.id), target, d.status, d.at ?? a.at, d.manual === true],
        );
      }
    }
    return applicantId;
  }

  const states = async (id: string) =>
    (
      expectRpcSuccess(await client.rpc("office_get_applicant_operational_states", { p_applicant_ids: [id], p_office_branch: "Mannheim" })) as {
        can_mark_nicht_angetreten: boolean;
        can_mark_manuell_erledigt: boolean;
      }[]
    )[0];
  const setOutcome = async (id: string, outcome: string) =>
    (
      expectRpcSuccess(
        await client.rpc("office_set_applicant_operational_outcome", {
          p_applicant_id: id,
          p_outcome: outcome,
          p_reason: null,
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
        }),
      ) as { outcome: string }[]
    )[0].outcome;
  const listedOnDashboard = async (id: string) =>
    (
      (expectRpcSuccess(await client.rpc("office_get_dashboard_summary", { p_office_branch: "Mannheim" })) as { exported_applicants: { applicant_id: string }[] }[])[0]
        .exported_applicants
    ).some((i) => i.applicant_id === id);
  // The export state decides eligibility here; the Lohn rule additionally needs the applicant to be Erledigt (an old Lohn
  // completion, nothing outstanding), which is added right before the check.
  const due = async (id: string) => {
    await markLohnCompleted(dbPool, id);
    const result = await dbPool.query("select 1 from public.internal_applicants_due_for_auto_archive($1, 10, array[$2]::uuid[])", [NOW, id]);
    return (result.rowCount ?? 0) > 0;
  };
  const archive = async (id: string) =>
    (await dbPool.query("select public.internal_archive_applicant($1, 'auto_export', null) as r", [id])).rows[0].r as string;

  type Expect = {
    listed: boolean; // "Zuletzt exportiert" and automatic-archive eligibility move together
    archive: "archived" | "export_in_flight" | "export_not_current";
    manuell: "not_eligible" | "export_in_flight" | "set";
    nicht: "set" | "export_in_flight";
  };

  const scenarios: [string, Attempt[], Expect][] = [
    ["normal success, no reconciliation problem", [{ status: "success", at: T(1) }], { listed: true, archive: "archived", manuell: "not_eligible", nicht: "set" }],
    ["normal already_current", [{ status: "already_current", at: T(1) }], { listed: true, archive: "archived", manuell: "not_eligible", nicht: "set" }],
    ["success -> partial_success (unresolved)", [{ status: "success", at: T(1) }, { status: "partial_success", at: T(2) }], { listed: false, archive: "export_in_flight", manuell: "export_in_flight", nicht: "export_in_flight" }],
    ["partial_success only", [{ status: "partial_success", at: T(1) }], { listed: false, archive: "export_in_flight", manuell: "export_in_flight", nicht: "export_in_flight" }],
    ["partial_success -> success (resolved)", [{ status: "partial_success", at: T(1) }, { status: "success", at: T(2) }], { listed: true, archive: "archived", manuell: "not_eligible", nicht: "set" }],
    ["partial_success -> already_current (resolved)", [{ status: "partial_success", at: T(1) }, { status: "already_current", at: T(2) }], { listed: true, archive: "archived", manuell: "not_eligible", nicht: "set" }],
    ["partial_success -> documents_only success that settles the outstanding document", [{ status: "partial_success", at: T(1), docs: [{ id: "A", status: "failed" }] }, { status: "success", scope: "documents_only", at: T(2), docs: [{ id: "A", status: "success" }] }], { listed: true, archive: "archived", manuell: "not_eligible", nicht: "set" }],
    ["success -> documents_only partial_success (documents unresolved again)", [{ status: "success", at: T(1) }, { status: "partial_success", scope: "documents_only", at: T(2), docs: [{ id: "A", status: "failed" }] }], { listed: false, archive: "export_in_flight", manuell: "export_in_flight", nicht: "export_in_flight" }],
    ["a success BEFORE the partial_success does not resolve it", [{ status: "success", at: T(1) }, { status: "partial_success", at: T(3) }], { listed: false, archive: "export_in_flight", manuell: "export_in_flight", nicht: "export_in_flight" }],
    ["partial_success -> failed does not resolve it", [{ status: "partial_success", at: T(1) }, { status: "failed", at: T(2) }], { listed: false, archive: "export_in_flight", manuell: "export_in_flight", nicht: "export_in_flight" }],
    ["success -> partial_success -> failed does not resolve it", [{ status: "success", at: T(1) }, { status: "partial_success", at: T(2) }, { status: "failed", at: T(3) }], { listed: false, archive: "export_in_flight", manuell: "export_in_flight", nicht: "export_in_flight" }],
    ["partial_success -> verification_failed does not resolve it", [{ status: "partial_success", at: T(1) }, { status: "verification_failed", at: T(2) }], { listed: false, archive: "export_in_flight", manuell: "export_in_flight", nicht: "export_in_flight" }],
    ["partial_success -> success -> partial_success (unresolved again)", [{ status: "partial_success", at: T(1) }, { status: "success", at: T(2) }, { status: "partial_success", at: T(3) }], { listed: false, archive: "export_in_flight", manuell: "export_in_flight", nicht: "export_in_flight" }],
    ["documents_only success but the outstanding document is still failed", [{ status: "partial_success", at: T(1), docs: [{ id: "A", status: "failed" }] }, { status: "success", scope: "documents_only", at: T(2) }], { listed: false, archive: "export_in_flight", manuell: "export_in_flight", nicht: "export_in_flight" }],
    ["documents_only success for a DIFFERENT document than the outstanding one", [{ status: "partial_success", at: T(1), docs: [{ id: "A", status: "failed" }] }, { status: "success", scope: "documents_only", at: T(2), docs: [{ id: "B", status: "success" }] }], { listed: false, archive: "export_in_flight", manuell: "export_in_flight", nicht: "export_in_flight" }],
    ["documents_only success but the partial has no outstanding document row (not provable)", [{ status: "partial_success", at: T(1) }, { status: "success", scope: "documents_only", at: T(2), docs: [{ id: "A", status: "success" }] }], { listed: false, archive: "export_in_flight", manuell: "export_in_flight", nicht: "export_in_flight" }],
    ["documents_only success for a different export context (target)", [{ status: "partial_success", at: T(1), docs: [{ id: "A", status: "failed" }] }, { status: "success", scope: "documents_only", at: T(2), target: "399999999", docs: [{ id: "A", status: "success" }] }], { listed: false, archive: "export_in_flight", manuell: "export_in_flight", nicht: "export_in_flight" }],
    ["full success for a different export context (target) does not resolve", [{ status: "partial_success", at: T(1), docs: [{ id: "A", status: "failed" }] }, { status: "success", at: T(2), target: "399999999" }], { listed: false, archive: "export_in_flight", manuell: "export_in_flight", nicht: "export_in_flight" }],
    ["one outstanding document settled, the other still reconciliation_required", [{ status: "partial_success", at: T(1), docs: [{ id: "A", status: "failed" }, { id: "B", status: "reconciliation_required" }] }, { status: "success", scope: "documents_only", at: T(2), docs: [{ id: "A", status: "success" }] }], { listed: false, archive: "export_in_flight", manuell: "export_in_flight", nicht: "export_in_flight" }],
    ["outstanding document settled, then failed again (latest evidence wins)", [{ status: "partial_success", at: T(1), docs: [{ id: "A", status: "failed" }] }, { status: "success", scope: "documents_only", at: T(2), docs: [{ id: "A", status: "success" }] }, { status: "failed", scope: "documents_only", at: T(3), docs: [{ id: "A", status: "failed" }] }], { listed: false, archive: "export_in_flight", manuell: "export_in_flight", nicht: "export_in_flight" }],
    ["both outstanding documents settled (one reconciled by Office first, as the unique settled-identity rule requires)", [{ status: "partial_success", at: T(1), docs: [{ id: "A", status: "failed" }, { id: "B", status: "failed", manual: true }] }, { status: "success", scope: "documents_only", at: T(2), docs: [{ id: "A", status: "success" }, { id: "B", status: "success" }] }], { listed: true, archive: "archived", manuell: "not_eligible", nicht: "set" }],
    ["outstanding document reconciled manually by Office, then a documents_only success", [{ status: "partial_success", at: T(1), docs: [{ id: "A", status: "failed", manual: true }] }, { status: "success", scope: "documents_only", at: T(2) }], { listed: true, archive: "archived", manuell: "not_eligible", nicht: "set" }],
    // unchanged rules for the other states
    ["failed only: not an export, manual completion stays available (unchanged); an automatic archive has no proven export", [{ status: "failed", at: T(1) }], { listed: false, archive: "export_not_current", manuell: "set", nicht: "set" }],
    ["success -> verification_failed: unresolved (unchanged)", [{ status: "success", at: T(1) }, { status: "verification_failed", at: T(2) }], { listed: true, archive: "export_in_flight", manuell: "export_in_flight", nicht: "export_in_flight" }],
    ["success -> pending: in flight (unchanged)", [{ status: "success", at: T(1) }, { status: "pending", at: T(2) }], { listed: true, archive: "export_in_flight", manuell: "export_in_flight", nicht: "export_in_flight" }],
  ];

  test.each(scenarios)("%s", async (_name, attempts, expected) => {
    // Lists and archive (one applicant), then the two outcome actions (separate applicants, they exclude each other).
    const a = await seed(attempts);
    const hasCompletion = attempts.some((x) => ["success", "already_current"].includes(x.status));
    expect(await listedOnDashboard(a)).toBe(expected.listed);
    const isDue = await due(a);
    // dashboard and archive selection move together; the archive additionally refuses unresolved exports
    // (the Lohn rule also leaves out an export in flight at selection time, so it is never even evaluated)
    if (hasCompletion) expect(isDue).toBe(expected.listed && expected.archive !== "export_in_flight");
    else expect(isDue).toBe(false);
    if (expected.archive === "archived") {
      // an archive of an applicant without a completed export (failed only) is allowed by the archive function itself
      expect(await archive(a)).toBe("archived");
    } else {
      expect(await archive(a)).toBe(expected.archive);
    }

    const m = await seed(attempts);
    const flags = await states(m);
    expect(flags.can_mark_manuell_erledigt).toBe(expected.manuell === "set");
    expect(await setOutcome(m, "manuell_erledigt")).toBe(expected.manuell);

    const n = await seed(attempts);
    expect((await states(n)).can_mark_nicht_angetreten).toBe(expected.nicht === "set");
    expect(await setOutcome(n, "nicht_angetreten")).toBe(expected.nicht);
  });

  test("a success of ANOTHER applicant never resolves the partial_success", async () => {
    const a = await seed([{ status: "partial_success", at: T(1) }]);
    await seed([{ status: "success", at: T(5) }]);
    expect(await archive(a)).toBe("export_in_flight");
    expect(await listedOnDashboard(a)).toBe(false);
  });

  test("the job run archives the resolved applicant and skips the unresolved one", async () => {
    await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'auto_archive_enabled'");
    const unresolved = await seed([{ status: "success", at: T(1) }, { status: "partial_success", at: T(2) }]);
    const resolved = await seed([{ status: "partial_success", at: T(1) }, { status: "success", at: T(2) }]);
    await markLohnCompleted(dbPool, unresolved);
    await markLohnCompleted(dbPool, resolved);
    const run = (
      expectRpcSuccess(
        await client.rpc("internal_run_applicant_auto_archive", { p_batch_size: 10, p_now: NOW, p_applicant_ids: [unresolved, resolved] }),
      ) as { mode: string; evaluated: number; archived: number; skipped_in_flight: number }[]
    )[0];
    expect(run).toMatchObject({ mode: "archive", evaluated: 1, archived: 1 });
    const archived = await dbPool.query("select applicant_id from public.applicant_archives where applicant_id = any($1::uuid[])", [[unresolved, resolved]]);
    expect(archived.rows.map((r) => r.applicant_id)).toEqual([resolved]);
  });

  test("history is not rewritten: the attempt rows are identical after every check", async () => {
    const a = await seed([{ status: "success", at: T(1) }, { status: "partial_success", at: T(2) }]);
    const snap = async () => (await dbPool.query("select to_jsonb(x) as r from public.applicant_zvoove_export_attempts x where applicant_id = $1 order by created_at", [a])).rows;
    const before = await snap();
    await listedOnDashboard(a);
    await due(a);
    await states(a);
    await archive(a);
    expect(await snap()).toEqual(before);
  });

  test("privileges: the new helper is not callable by any API role", async () => {
    const { rows } = await dbPool.query(
      `select has_function_privilege('anon', 'public.internal_applicant_has_unresolved_partial_export(uuid)', 'execute') as a,
              has_function_privilege('authenticated', 'public.internal_applicant_has_unresolved_partial_export(uuid)', 'execute') as b,
              has_function_privilege('service_role', 'public.internal_applicant_has_unresolved_partial_export(uuid)', 'execute') as c`,
    );
    expect(rows[0]).toEqual({ a: false, b: false, c: false });
  });
});
