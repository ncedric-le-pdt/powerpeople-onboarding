import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData, saveValidAddress } from "../../helpers/applicant-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type OfficeApplicantItem = {
  applicant_id: string;
  first_name: string | null;
  last_name: string | null;
  email: string;
  status: string;
  current_step: number;
  current_status: string | null;
  last_activity_at: string | null;
  created_at: string;
};

type OfficeListApplicantsResult = {
  items: OfficeApplicantItem[];
  total_count: number;
};

// office_list_applicants is deliberately exercised only through the
// service-role client here — anon/authenticated denial and the "no
// PUBLIC execution leakage" check live in permissions.test.ts alongside
// every other business RPC, so they aren't duplicated in this file.
describe.skipIf(!hasIsolatedTestEnvironment)("office_list_applicants", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();

  beforeAll(() => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
  });

  afterEach(async () => {
    await tracker.cleanup(client, dbPool);
  });

  /**
   * office_list_applicants always returns exactly one row —
   * `(items jsonb, total_count bigint)` — never one row per applicant.
   * This helper unwraps that single row so every test below can work
   * with `.items`/`.total_count` directly.
   */
  async function listApplicants(args: Record<string, unknown> = {}): Promise<OfficeListApplicantsResult> {
    const result = await client.rpc("office_list_applicants", { p_office_branch: "Mannheim", ...args });
    const rows = expectRpcSuccess(result) as OfficeListApplicantsResult[];
    expect(rows).toHaveLength(1);
    return rows[0];
  }

  /**
   * Creates one applicant with a saved personal-data draft, tracked for
   * cleanup. firstName/lastName/email default to marker-derived values so
   * a search for `marker` finds exactly the applicants a test created,
   * regardless of what other synthetic data exists in the shared local
   * database (including from concurrently running test files).
   */
  async function createApplicant(
    marker: string,
    overrides: { firstName?: string; lastName?: string; email?: string } = {},
  ): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client, {
      email: overrides.email ?? `${marker}-${randomUUID()}@example.invalid`,
    });
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, {
      firstName: overrides.firstName ?? `${marker}First`,
      lastName: overrides.lastName ?? `${marker}Last`,
    });
    return applicantId;
  }

  async function setApplicantStatus(applicantId: string, status: string): Promise<void> {
    await dbPool.query("update public.applicants set status = $1 where id = $2", [status, applicantId]);
  }

  async function setLastActivity(applicantId: string, value: string | null): Promise<void> {
    await dbPool.query("update public.applicants set last_activity_at = $1 where id = $2", [value, applicantId]);
  }

  async function setCurrentStatus(applicantId: string, currentStatus: string | null): Promise<void> {
    await dbPool.query(
      "update public.applicant_profiles set current_status = $1::public.current_status_enum where applicant_id = $2",
      [currentStatus, applicantId],
    );
  }

  test("returns exactly the office-safe column set per item — no iban/tax_id/token columns", async () => {
    const marker = `cols${randomUUID().slice(0, 8)}`;
    await createApplicant(marker);

    const result = await listApplicants({ p_search: marker, p_page: 1, p_page_size: 10 });
    expect(result.items).toHaveLength(1);
    expect(Object.keys(result.items[0]).sort()).toEqual(
      [
        "applicant_id",
        "created_at",
        "current_status",
        "current_step",
        "email",
        "first_name",
        "last_activity_at",
        "last_name",
        "status",
        "workflow_status",
      ].sort(),
    );
  });

  test("search matches first name, last name, and email substrings, case-insensitively", async () => {
    const marker = `srch${randomUUID().slice(0, 8)}`;
    const byFirstName = await createApplicant(`${marker}-a`, { firstName: `${marker}-Anna`, lastName: "Normal" });
    const byLastName = await createApplicant(`${marker}-b`, { firstName: "Normal", lastName: `${marker}-Bergmann` });
    const byEmail = await createApplicant(`${marker}-c`, {
      firstName: "Normal",
      lastName: "Normal2",
      email: `${marker}@example.invalid`,
    });
    // Control row: shares nothing with `marker` and must never match.
    await createApplicant(`ctrl${randomUUID().slice(0, 8)}`, { firstName: "Unrelated", lastName: "Person" });

    const result = await listApplicants({ p_search: marker.toUpperCase(), p_page: 1, p_page_size: 50 });
    const ids = result.items.map((r) => r.applicant_id);
    expect(ids.sort()).toEqual([byFirstName, byLastName, byEmail].sort());
    expect(result.total_count).toBe(3);
  });

  test("search matches a concatenated 'first last' query even though neither column alone contains it", async () => {
    const marker = `fl${randomUUID().slice(0, 8)}`;
    const applicantId = await createApplicant(marker, { firstName: `${marker}Anna`, lastName: "Muster" });
    await createApplicant(`ctrl${randomUUID().slice(0, 8)}`, { firstName: "Unrelated", lastName: "Person" });

    const result = await listApplicants({ p_search: `${marker}Anna Muster`, p_page: 1, p_page_size: 10 });
    expect(result.items.map((r) => r.applicant_id)).toEqual([applicantId]);
  });

  test("search matches a concatenated 'last first' query (reversed order)", async () => {
    const marker = `lf${randomUUID().slice(0, 8)}`;
    const applicantId = await createApplicant(marker, { firstName: `${marker}Anna`, lastName: "Muster" });

    const result = await listApplicants({ p_search: `Muster ${marker}Anna`, p_page: 1, p_page_size: 10 });
    expect(result.items.map((r) => r.applicant_id)).toEqual([applicantId]);
  });

  test("search matches an applicant-id substring", async () => {
    const marker = `id${randomUUID().slice(0, 8)}`;
    const applicantId = await createApplicant(marker);
    await createApplicant(`ctrl${randomUUID().slice(0, 8)}`);

    const result = await listApplicants({ p_search: applicantId, p_page: 1, p_page_size: 10 });
    expect(result.items.map((r) => r.applicant_id)).toEqual([applicantId]);

    // A substring of the id (not just the full id) also matches.
    const partial = await listApplicants({ p_search: applicantId.slice(0, 12), p_page: 1, p_page_size: 50 });
    expect(partial.items.map((r) => r.applicant_id)).toContain(applicantId);
  });

  describe("phone-number search", () => {
    test("a national-format search matches an international-format stored number", async () => {
      const marker = `ph${randomUUID().slice(0, 8)}`;
      const applicantId = await createApplicant(marker);
      expectRpcSuccess(await saveValidAddress(client, applicantId, { contactPhone: "+49 176 12345678" }));

      const result = await listApplicants({ p_search: "0176 12345678", p_page: 1, p_page_size: 50 });
      expect(result.items.map((r) => r.applicant_id)).toContain(applicantId);
    });

    test("an international-format search (00 prefix) matches a national-format stored number", async () => {
      const marker = `ph${randomUUID().slice(0, 8)}`;
      const applicantId = await createApplicant(marker);
      expectRpcSuccess(await saveValidAddress(client, applicantId, { contactPhone: "0176 99887766" }));

      const result = await listApplicants({ p_search: "0049 176 99887766", p_page: 1, p_page_size: 50 });
      expect(result.items.map((r) => r.applicant_id)).toContain(applicantId);
    });

    test("spaces, dashes, and parentheses in the stored number are ignored", async () => {
      const marker = `ph${randomUUID().slice(0, 8)}`;
      const applicantId = await createApplicant(marker);
      expectRpcSuccess(await saveValidAddress(client, applicantId, { contactPhone: "(0176) 555-4433" }));

      const result = await listApplicants({ p_search: "017655544 33", p_page: 1, p_page_size: 50 });
      expect(result.items.map((r) => r.applicant_id)).toContain(applicantId);
    });

    test("an unrelated phone number does not match", async () => {
      const marker = `ph${randomUUID().slice(0, 8)}`;
      const applicantId = await createApplicant(marker);
      expectRpcSuccess(await saveValidAddress(client, applicantId, { contactPhone: "+49 176 00000001" }));

      const result = await listApplicants({ p_search: "017699999999", p_page: 1, p_page_size: 50 });
      expect(result.items.map((r) => r.applicant_id)).not.toContain(applicantId);
    });
  });

  test("a search with no matches returns items: [] and total_count: 0", async () => {
    const result = await listApplicants({ p_search: `nomatch-${randomUUID()}`, p_page: 1, p_page_size: 10 });
    expect(result.items).toEqual([]);
    expect(result.total_count).toBe(0);
  });

  test("default status filter (p_status omitted) excludes archived but includes everything else", async () => {
    const marker = `stat${randomUUID().slice(0, 8)}`;
    const inProgress = await createApplicant(`${marker}-ip`);
    const submitted = await createApplicant(`${marker}-sub`);
    await setApplicantStatus(submitted, "submitted");
    const completed = await createApplicant(`${marker}-comp`);
    await setApplicantStatus(completed, "completed");
    const archived = await createApplicant(`${marker}-arc`);
    await setApplicantStatus(archived, "archived");

    const result = await listApplicants({ p_search: marker, p_page: 1, p_page_size: 50 });
    const ids = result.items.map((r) => r.applicant_id);
    expect(ids.sort()).toEqual([inProgress, submitted, completed].sort());
    expect(ids).not.toContain(archived);
    expect(result.total_count).toBe(3);
  });

  test("an explicit p_status of 'archived' returns only archived applicants", async () => {
    const marker = `arcf${randomUUID().slice(0, 8)}`;
    const inProgress = await createApplicant(`${marker}-ip`);
    const archived = await createApplicant(`${marker}-arc`);
    await setApplicantStatus(archived, "archived");

    const result = await listApplicants({ p_search: marker, p_status: "archived", p_page: 1, p_page_size: 50 });
    expect(result.items.map((r) => r.applicant_id)).toEqual([archived]);
    expect(result.items.map((r) => r.applicant_id)).not.toContain(inProgress);
    expect(result.total_count).toBe(1);
  });

  test("p_current_status filters on the applicant_profiles current_status column", async () => {
    const marker = `cs${randomUUID().slice(0, 8)}`;
    const employed = await createApplicant(`${marker}-emp`);
    await setCurrentStatus(employed, "employed");
    const apprentice = await createApplicant(`${marker}-app`);
    await setCurrentStatus(apprentice, "apprentice");

    const result = await listApplicants({
      p_search: marker,
      p_current_status: "apprentice",
      p_page: 1,
      p_page_size: 50,
    });
    expect(result.items.map((r) => r.applicant_id)).toEqual([apprentice]);
    expect(result.total_count).toBe(1);
  });

  test("sort by name asc/desc orders by last_name then first_name", async () => {
    const marker = `name${randomUUID().slice(0, 8)}`;
    const a = await createApplicant(`${marker}-a`, { firstName: "Anna", lastName: `${marker}Adler` });
    const b = await createApplicant(`${marker}-b`, { firstName: "Bruno", lastName: `${marker}Berger` });
    const c = await createApplicant(`${marker}-c`, { firstName: "Clara", lastName: `${marker}Cerny` });

    const asc = await listApplicants({ p_search: marker, p_sort_by: "name", p_sort_dir: "asc", p_page_size: 50 });
    expect(asc.items.map((r) => r.applicant_id)).toEqual([a, b, c]);

    const desc = await listApplicants({ p_search: marker, p_sort_by: "name", p_sort_dir: "desc", p_page_size: 50 });
    expect(desc.items.map((r) => r.applicant_id)).toEqual([c, b, a]);
  });

  test("sort by status orders by the applicant_status_enum's declared progression", async () => {
    const marker = `stsort${randomUUID().slice(0, 8)}`;
    const inProgress = await createApplicant(`${marker}-ip`);
    const submitted = await createApplicant(`${marker}-sub`);
    await setApplicantStatus(submitted, "submitted");
    const completed = await createApplicant(`${marker}-comp`);
    await setApplicantStatus(completed, "completed");

    // p_status left null (default) — excludes archived, which is fine:
    // this test only needs to prove ordering among the other three.
    const asc = await listApplicants({ p_search: marker, p_sort_by: "status", p_sort_dir: "asc", p_page_size: 50 });
    expect(asc.items.map((r) => r.applicant_id)).toEqual([inProgress, submitted, completed]);
  });

  test("sort by last_activity respects direction and puts nulls last regardless of direction", async () => {
    const marker = `la${randomUUID().slice(0, 8)}`;
    const earliest = await createApplicant(`${marker}-e`);
    await setLastActivity(earliest, "2026-01-01T00:00:00Z");
    const latest = await createApplicant(`${marker}-l`);
    await setLastActivity(latest, "2026-06-01T00:00:00Z");
    const never = await createApplicant(`${marker}-n`);
    await setLastActivity(never, null);

    const desc = await listApplicants({
      p_search: marker,
      p_sort_by: "last_activity",
      p_sort_dir: "desc",
      p_page_size: 50,
    });
    expect(desc.items.map((r) => r.applicant_id)).toEqual([latest, earliest, never]);

    const asc = await listApplicants({
      p_search: marker,
      p_sort_by: "last_activity",
      p_sort_dir: "asc",
      p_page_size: 50,
    });
    expect(asc.items.map((r) => r.applicant_id)).toEqual([earliest, latest, never]);
  });

  test("sort by created orders by created_at", async () => {
    const marker = `cr${randomUUID().slice(0, 8)}`;
    const first = await createApplicant(`${marker}-1`);
    const second = await createApplicant(`${marker}-2`);
    const third = await createApplicant(`${marker}-3`);

    const asc = await listApplicants({ p_search: marker, p_sort_by: "created", p_sort_dir: "asc", p_page_size: 50 });
    expect(asc.items.map((r) => r.applicant_id)).toEqual([first, second, third]);
  });

  test("pagination: exact total_count and gap-free, non-overlapping pages", async () => {
    const marker = `pg${randomUUID().slice(0, 8)}`;
    const ids = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push(await createApplicant(`${marker}-${i}`));
    }

    const page1 = await listApplicants({
      p_search: marker,
      p_sort_by: "created",
      p_sort_dir: "asc",
      p_page: 1,
      p_page_size: 2,
    });
    const page2 = await listApplicants({
      p_search: marker,
      p_sort_by: "created",
      p_sort_dir: "asc",
      p_page: 2,
      p_page_size: 2,
    });
    const page3 = await listApplicants({
      p_search: marker,
      p_sort_by: "created",
      p_sort_dir: "asc",
      p_page: 3,
      p_page_size: 2,
    });

    expect(page1.items).toHaveLength(2);
    expect(page2.items).toHaveLength(2);
    expect(page3.items).toHaveLength(1);
    expect(page1.total_count).toBe(5);
    expect(page2.total_count).toBe(5);
    expect(page3.total_count).toBe(5);

    const collected = [...page1.items, ...page2.items, ...page3.items].map((r) => r.applicant_id);
    expect(collected).toEqual(ids);
  });

  test("total_count is preserved even when the requested page is beyond the last page (zero-row page)", async () => {
    const marker = `beyond${randomUUID().slice(0, 8)}`;
    const ids = [];
    for (let i = 0; i < 7; i += 1) {
      ids.push(await createApplicant(`${marker}-${i}`));
    }

    // Normal first page: all 7 fit in one page of size 25.
    const firstPage = await listApplicants({ p_search: marker, p_page: 1, p_page_size: 25 });
    expect(firstPage.items).toHaveLength(7);
    expect(firstPage.total_count).toBe(7);

    // Page 4 of size 25 is far past the last page (offset 75 >> 7 rows) —
    // items must be empty, but total_count must still be the real,
    // full filtered count, not 0 and not missing. This is the exact
    // bug the jsonb {items, total_count} contract fixes: total_count no
    // longer comes from a per-row window column, so an empty page can
    // never lose it.
    const beyondLastPage = await listApplicants({ p_search: marker, p_page: 4, p_page_size: 25 });
    expect(beyondLastPage.items).toEqual([]);
    expect(beyondLastPage.total_count).toBe(7);
  });

  test("p_page < 1 is rejected", async () => {
    const result = await client.rpc("office_list_applicants", { p_office_branch: "Mannheim", p_page: 0 });
    expectRpcError(result, "P0004");
  });

  test("p_page_size out of [1, 100] is rejected", async () => {
    expectRpcError(
      await client.rpc("office_list_applicants", { p_office_branch: "Mannheim", p_page_size: 0 }),
      "P0004",
    );
    expectRpcError(
      await client.rpc("office_list_applicants", { p_office_branch: "Mannheim", p_page_size: 101 }),
      "P0004",
    );
  });

  test("an unsupported p_sort_by is rejected", async () => {
    const result = await client.rpc("office_list_applicants", {
      p_office_branch: "Mannheim",
      p_sort_by: "not-a-column",
    });
    expectRpcError(result, "P0004");
  });

  test("an unsupported p_sort_dir is rejected", async () => {
    const result = await client.rpc("office_list_applicants", {
      p_office_branch: "Mannheim",
      p_sort_dir: "sideways",
    });
    expectRpcError(result, "P0004");
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip("office_list_applicants tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
