import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

// Lohn Archiv (20261126090000_lohn_archive_views.sql): thin Lohn wrappers over the Office lifecycle functions.
// Branch comes from lohn_users in the database; the data is the Office data; sensitive/staff-identifying fields are
// removed; the Lohn work queues are untouched.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type View = "archive" | "retention" | "deletion_review";
type Item = Record<string, unknown> & { applicant_id: string; review_history: Record<string, unknown>[] };

describe.skipIf(!hasIsolatedTestEnvironment)("Lohn archive views", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const lohnMannheimEmail = generateSyntheticLohnEmail();
  const lohnHannoverEmail = generateSyntheticLohnEmail();
  let officeUserId: string;
  let lohnMannheim: string;
  let lohnHannover: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    lohnMannheim = (await ensureTestLohnUser(client, { email: lohnMannheimEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    lohnHannover = (await ensureTestLohnUser(client, { email: lohnHannoverEmail, password: "Test-Password-1!", branch: "Hannover" })).userId;
  });

  afterEach(async () => {
    await dbPool.query("update public.applicant_lifecycle_settings set value = 'false' where key in ('auto_archive_enabled', 'retention_handoff_enabled', 'retention_deletion_enabled', 'lifecycle_routing_enabled')");
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestLohnUser(client, lohnMannheimEmail);
    await deleteTestLohnUser(client, lohnHannoverEmail);
    await dbPool.end();
  });

  async function applicant(options: { firstName?: string; branch?: "Mannheim" | "Hannover"; withDocuments?: boolean } = {}): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(
      await saveValidPersonalData(client, applicantId, {
        nationality: "Deutschland",
        ...(options.firstName ? { firstName: options.firstName } : {}),
        ...(options.branch ? { branch: options.branch } : {}),
      }),
    );
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() - interval '1 hour' where id = $1", [applicantId]);
    await dbPool.query("update public.applicant_profiles set is_eu_citizen = true, current_status = null, iban = 'DE89370400440532013000', account_holder = 'Test Halter', tax_id = '12345678901', social_security_number = '12 345678 A 123' where applicant_id = $1", [applicantId]);
    expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
    if (!options.withDocuments) {
      await dbPool.query(
        `insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id)
         select r.id, r.applicant_id from public.applicant_document_requirements r where r.applicant_id = $1 on conflict do nothing`,
        [applicantId],
      );
    }
    return applicantId;
  }

  async function archivedFor(id: string, days: number, branch: "Mannheim" | "Hannover" = "Mannheim") {
    expectRpcSuccess(
      await client.rpc("office_archive_applicant", { p_applicant_id: id, p_office_user_id: officeUserId, p_office_branch: branch, p_reason: "Test" }),
    );
    await dbPool.query(
      `update public.applicant_archives
       set archived_at = now() - ($2::numeric * interval '1 day'), inactive_since = now() - (($2::numeric + 5) * interval '1 day')
       where applicant_id = $1`,
      [id, days],
    );
    await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'lifecycle_routing_enabled'");
    expectRpcSuccess(await client.rpc("internal_run_applicant_lifecycle_routing", { p_batch_size: 100, p_applicant_ids: [id] }));
  }

  async function lohnList(userId: string, view: View, search: string | null = null) {
    const row = (
      expectRpcSuccess(
        await client.rpc("lohn_list_archived_applicants", {
          p_lohn_user_id: userId,
          p_search: search,
          p_operational_outcome: null,
          p_page: 1,
          p_page_size: 100,
          p_view: view,
        }),
      ) as { items: Item[]; total_count: number | string }[]
    )[0];
    return { items: row.items, ids: row.items.map((i) => i.applicant_id), total: Number(row.total_count) };
  }
  async function officeList(view: View, search: string | null = null, branch = "Mannheim") {
    const row = (
      expectRpcSuccess(
        await client.rpc("office_list_archived_applicants", { p_search: search, p_operational_outcome: null, p_page: 1, p_page_size: 100, p_office_branch: branch, p_view: view }),
      ) as { items: Item[]; total_count: number | string }[]
    )[0];
    return { items: row.items, ids: row.items.map((i) => i.applicant_id), total: Number(row.total_count) };
  }
  const lohnOverview = async (userId: string, search: string | null = null) => {
    const row = (
      expectRpcSuccess(await client.rpc("lohn_get_archive_overview", { p_lohn_user_id: userId, p_search: search, p_operational_outcome: null })) as {
        archive_total: number | string; retention_total: number | string; deletion_review_total: number | string;
      }[]
    )[0];
    return { archive: Number(row.archive_total), retention: Number(row.retention_total), deletion: Number(row.deletion_review_total) };
  };
  const detail = (userId: string, id: string) => client.rpc("lohn_get_archived_applicant_detail", { p_lohn_user_id: userId, p_applicant_id: id });

  test("all three views list the same records as Office for the Lohn user's branch, with the same counts", async () => {
    const marker = `Lz${randomUUID().slice(0, 6)}`;
    const recent = await applicant({ firstName: `${marker}A` });
    await archivedFor(recent, 10);
    const open = await applicant({ firstName: `${marker}B`, withDocuments: true });
    await archivedFor(open, 40);
    const done = await applicant({ firstName: `${marker}C` });
    await archivedFor(done, 40);

    for (const [view, id] of [["archive", recent], ["retention", open], ["deletion_review", done]] as const) {
      const lohn = await lohnList(lohnMannheim, view, marker);
      const office = await officeList(view, marker);
      expect(lohn.ids, view).toEqual(office.ids);
      expect(lohn.ids, view).toEqual([id]);
      expect(lohn.total).toBe(office.total);
    }
    const counts = await lohnOverview(lohnMannheim, marker);
    expect(counts).toEqual({ archive: 1, retention: 1, deletion: 1 });
  });

  test("a list item equals the Office item except that staff names are removed from the review history", async () => {
    const id = await applicant({ withDocuments: true });
    await archivedFor(id, 40);
    expectRpcSuccess(
      await client.rpc("office_resolve_retention_review", { p_applicant_id: id, p_office_user_id: officeUserId, p_office_branch: "Mannheim", p_note: "Unterlagen fehlen dauerhaft" }),
    );
    const office = (await officeList("retention", id)).items[0];
    const lohn = (await lohnList(lohnMannheim, "retention", id)).items[0];
    const stripNames = (item: Item) => ({ ...item, review_history: item.review_history.map((entry) => Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "resolved_by_name"))) });
    expect(lohn).toEqual(stripNames(office));
    expect(office.review_history.some((h) => h.resolved_by_name != null)).toBe(true);
    expect(lohn.review_history.length).toBeGreaterThan(0);
    for (const entry of lohn.review_history) expect("resolved_by_name" in entry).toBe(false);
    // the evidence stays: the note and what was open
    expect(JSON.stringify(lohn.review_history)).toContain("Unterlagen fehlen dauerhaft");
  });

  test("branch isolation: another branch's Lohn user sees nothing of it, in lists, counts and detail", async () => {
    const id = await applicant({ firstName: `Lh${randomUUID().slice(0, 6)}` });
    await archivedFor(id, 40);
    expect((await lohnList(lohnMannheim, "deletion_review")).ids).toContain(id);
    expect((await lohnList(lohnHannover, "deletion_review")).ids).not.toContain(id);
    expect((await lohnList(lohnHannover, "archive")).ids).not.toContain(id);
    const hannover = await lohnOverview(lohnHannover);
    expect((await lohnList(lohnHannover, "deletion_review")).total).toBe(hannover.deletion);
    expectRpcError(await detail(lohnHannover, id), "P0002");
    expect(expectRpcSuccess(await detail(lohnMannheim, id))).toHaveLength(1);
  });

  test("not a Lohn user: an Office user id, an unknown id and null are refused by every function (42501)", async () => {
    const id = await applicant();
    await archivedFor(id, 10);
    for (const caller of [officeUserId, randomUUID(), null]) {
      expectRpcError(await client.rpc("lohn_list_archived_applicants", { p_lohn_user_id: caller }), "42501");
      expectRpcError(await client.rpc("lohn_get_archive_overview", { p_lohn_user_id: caller }), "42501");
      expectRpcError(await client.rpc("lohn_get_archived_applicant_detail", { p_lohn_user_id: caller, p_applicant_id: id }), "42501");
    }
  });

  test("the wrappers are callable by service_role only, never by anon or authenticated", async () => {
    const { rows } = await dbPool.query(
      `select p.proname,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as authenticated,
              has_function_privilege('service_role', p.oid, 'execute') as service_role
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname in ('lohn_list_archived_applicants', 'lohn_get_archive_overview', 'lohn_get_archived_applicant_detail', 'internal_lohn_archive_item')
       order by p.proname`,
    );
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row.anon, row.proname).toBe(false);
      expect(row.authenticated, row.proname).toBe(false);
    }
    expect(rows.find((r) => r.proname === "internal_lohn_archive_item").service_role).toBe(false);
    expect(rows.filter((r) => r.proname !== "internal_lohn_archive_item").every((r) => r.service_role === true)).toBe(true);
  });

  test("detail: lifecycle item, identity data, documents, bank and tax data, but no social-security number", async () => {
    const id = await applicant({ firstName: `Dt${randomUUID().slice(0, 6)}`, withDocuments: true });
    await archivedFor(id, 40);
    const row = (expectRpcSuccess(await detail(lohnMannheim, id)) as { archive_item: Item; detail: Record<string, unknown>; documents: unknown[] }[])[0];
    expect(row.archive_item.applicant_id).toBe(id);
    expect(row.archive_item.lifecycle_stage).toBe("retention");
    expect(row.detail).toMatchObject({ applicant_id: id, last_name: "Testperson" });
    expect(row.detail).toMatchObject({ iban: "DE89370400440532013000", account_holder: "Test Halter", tax_id: "12345678901" });
    expect("tax_id_provided_to_other_employer" in row.detail).toBe(true);
    expect("social_security_number" in row.detail).toBe(false);
    expect(JSON.stringify(row)).not.toContain("12 345678 A 123");
    expect(Array.isArray(row.documents)).toBe(true);
    expect(row.documents.length).toBeGreaterThan(0);
  });

  test("bank and tax data are returned only to a Lohn user of the applicant's branch; list and overview never carry them", async () => {
    const id = await applicant({ firstName: `Bk${randomUUID().slice(0, 6)}` });
    await archivedFor(id, 10);
    // another branch: indistinguishable from a missing applicant, nothing is returned
    expectRpcError(await detail(lohnHannover, id), "P0002");
    // a non-Lohn id is refused outright
    expectRpcError(await detail(randomUUID(), id), "42501");
    for (const view of ["archive", "retention", "deletion_review"] as const) {
      expect(JSON.stringify(await lohnList(lohnMannheim, view))).not.toMatch(/DE89370400440532013000|12345678901|Test Halter/);
    }
    expect(JSON.stringify(await lohnOverview(lohnMannheim))).not.toMatch(/DE89370400440532013000|12345678901/);
  });

  test("detail: an applicant that is not archived (or does not exist) is not found, not an empty page", async () => {
    const active = await applicant();
    expectRpcError(await detail(lohnMannheim, active), "P0002");
    expectRpcError(await detail(lohnMannheim, randomUUID()), "P0002");
  });

  test("reading changes nothing: no lifecycle row is written and the Lohn work queues do not contain archived people", async () => {
    const id = await applicant();
    await archivedFor(id, 40);
    const before = await dbPool.query("select to_jsonb(a) as a from public.applicant_archives a where applicant_id = $1", [id]);
    await lohnList(lohnMannheim, "deletion_review");
    await lohnOverview(lohnMannheim);
    expectRpcSuccess(await detail(lohnMannheim, id));
    const after = await dbPool.query("select to_jsonb(a) as a from public.applicant_archives a where applicant_id = $1", [id]);
    expect(after.rows).toEqual(before.rows);
    const queues = await Promise.all(
      (["exported", "recent", "completed"] as const).map(async (state) =>
        expectRpcSuccess(await client.rpc("lohn_list_reviews", { p_lohn_user_id: lohnMannheim, p_state: state, p_page: 1, p_page_size: 100 })) as { items: { applicant_id: string }[] }[],
      ),
    );
    for (const q of queues) expect(q[0].items.map((i) => i.applicant_id)).not.toContain(id);
  });
});
