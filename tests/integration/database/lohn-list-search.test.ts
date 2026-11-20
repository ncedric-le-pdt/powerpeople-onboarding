import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { createExportedApplicantForTest, deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

// Lohn list search (lohn_list_reviews.p_search): server-side, branch scoped,
// filtered total_count / pagination, LIKE metacharacters escaped.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type ListRow = { items: { applicant_id: string; personalnummer: string | null }[]; total_count: number | string };

describe.skipIf(!hasIsolatedTestEnvironment)("Lohn list search", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const lohnEmail = generateSyntheticLohnEmail();
  const otherLohnEmail = generateSyntheticLohnEmail();
  let officeUserId: string;
  let lohnUserId: string;
  let otherLohnUserId: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    lohnUserId = (await ensureTestLohnUser(client, { email: lohnEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    otherLohnUserId = (await ensureTestLohnUser(client, { email: otherLohnEmail, password: "Test-Password-1!", branch: "Hannover" })).userId;
  });

  afterEach(async () => {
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
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestLohnUser(client, lohnEmail);
    await deleteTestLohnUser(client, otherLohnEmail);
    await dbPool.end();
  });

  const list = async (search: string | null, opts: { page?: number; size?: number; userId?: string; state?: string } = {}) =>
    (
      expectRpcSuccess(
        await client.rpc("lohn_list_reviews", {
          p_lohn_user_id: opts.userId ?? lohnUserId,
          p_state: opts.state ?? "exported",
          p_page: opts.page ?? 1,
          p_page_size: opts.size ?? 25,
          p_search: search,
        }),
      ) as ListRow[]
    )[0];

  async function person(first: string, last: string) {
    const { applicantId } = await createExportedApplicantForTest(client, tracker, officeUserId, { eu: true });
    await dbPool.query("update public.applicant_profiles set first_name = $2, last_name = $3 where applicant_id = $1", [applicantId, first, last]);
    const pn = (await dbPool.query("select personalnummer from public.zvoove_links where applicant_id = $1", [applicantId])).rows[0].personalnummer as string;
    return { applicantId, pn };
  }

  test("finds by first name, last name, full name (both orders) and Personalnummer, case-insensitively", async () => {
    const tag = `Zq${Date.now().toString(36)}`;
    const a = await person(`Anna${tag}`, `Muster${tag}`);
    const b = await person(`Bernd${tag}`, `Beispiel${tag}`);
    const ids = async (s: string) => (await list(s)).items.map((i) => i.applicant_id).sort();

    expect(await ids(`anna${tag}`)).toEqual([a.applicantId]);
    expect(await ids(`MUSTER${tag}`)).toEqual([a.applicantId]);
    expect(await ids(`Anna${tag} Muster${tag}`)).toEqual([a.applicantId]);
    expect(await ids(`Muster${tag} Anna${tag}`)).toEqual([a.applicantId]);
    expect(await ids(`Beispiel${tag}, Bernd${tag}`)).toEqual([b.applicantId]);
    expect(await ids(a.pn)).toContain(a.applicantId);
    expect((await list(a.pn)).items.find((i) => i.applicant_id === a.applicantId)?.personalnummer).toBe(a.pn);
    expect(await ids(tag)).toEqual([a.applicantId, b.applicantId].sort());
  });

  test("total_count and pagination describe the filtered set", async () => {
    const tag = `Pg${Date.now().toString(36)}`;
    await person(`A${tag}`, `Seite${tag}`);
    await person(`B${tag}`, `Seite${tag}`);
    await person(`C${tag}`, `Seite${tag}`);
    const p1 = await list(`Seite${tag}`, { size: 2, page: 1 });
    const p2 = await list(`Seite${tag}`, { size: 2, page: 2 });
    expect([Number(p1.total_count), p1.items.length, Number(p2.total_count), p2.items.length]).toEqual([3, 2, 3, 1]);
    const all = new Set([...p1.items, ...p2.items].map((i) => i.applicant_id));
    expect(all.size).toBe(3);
  });

  test("other states and other branches never match; no match gives an empty result with total 0", async () => {
    const tag = `Br${Date.now().toString(36)}`;
    await person(`Eva${tag}`, `Zweig${tag}`);
    expect(Number((await list(`Zweig${tag}`, { userId: otherLohnUserId })).total_count)).toBe(0);
    expect(Number((await list(`Zweig${tag}`, { state: "completed" })).total_count)).toBe(0);
    const none = await list(`Niemand${tag}`);
    expect([none.items, Number(none.total_count)]).toEqual([[], 0]);
  });

  test("LIKE metacharacters are literal, blank searches mean no filter, overlong searches are refused", async () => {
    const tag = `Mc${Date.now().toString(36)}`;
    await person(`Max${tag}`, `Meta${tag}`);
    expect(Number((await list("%")).total_count)).toBe(0);
    expect(Number((await list("_")).total_count)).toBe(0);
    expect(Number((await list(`Max${tag}%`)).total_count)).toBe(0);
    const unfiltered = Number((await list(null)).total_count);
    expect(Number((await list("   ")).total_count)).toBe(unfiltered);
    expectRpcError(await client.rpc("lohn_list_reviews", { p_lohn_user_id: lohnUserId, p_state: "exported", p_search: "x".repeat(101) }), "P0004");
  });
});
