import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  berlinTodayForTest,
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidEmployment,
  saveValidEmploymentV2,
  type EmploymentV2Overrides,
} from "../../helpers/applicant-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

// Nebenbeschäftigung employer / training company (20261021090000_secondary_
// employer_name.sql): the dedicated secondary_employer_name column, the single
// authoritative update_employment_v2 (new argument list, old function dropped),
// the completeness predicate, the submission gate, and the stale-value rules.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const VALID_DECLARATIONS = {
  p_information_correct: true,
  p_privacy_notice_acknowledged: true,
  p_document_authenticity_confirmed: false,
  p_privacy_notice_version: "test-v1",
};

describe.skipIf(!hasIsolatedTestEnvironment)("secondary employer name", { timeout: 120_000 }, () => {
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

  async function sql<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
    return (await dbPool.query(text, params)).rows as T[];
  }

  async function newApplicant(): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    return applicantId;
  }

  async function stored(applicantId: string) {
    const [row] = await sql<{
      name: string | null;
      has: boolean | null;
      type: string | null;
      other: string | null;
    }>(
      `select secondary_employer_name as name, has_secondary_employment as has,
              secondary_employment_type::text as type, secondary_employment_other as other
         from public.applicant_profiles where applicant_id = $1`,
      [applicantId],
    );
    return row;
  }

  const saveV2 = (applicantId: string, overrides: EmploymentV2Overrides) =>
    saveValidEmploymentV2(client, applicantId, { desiredStartDate: "2027-01-01", ...overrides });

  const submit = (applicantId: string) =>
    client.rpc("submit_applicant_onboarding", { p_applicant_id: applicantId, ...VALID_DECLARATIONS });

  describe("one authoritative update_employment_v2", () => {
    test("exactly one overload exists, with the new trailing defaulted argument, and privileges stay service_role-only", async () => {
      const rows = await sql<{ args: string; defaults: number; secdef: boolean; config: string[] | null; acl: string | null }>(
        `select pg_get_function_identity_arguments(p.oid) as args, p.pronargdefaults as defaults,
                p.prosecdef as secdef, p.proconfig as config, p.proacl::text as acl
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = 'update_employment_v2'`,
      );
      expect(rows).toHaveLength(1);
      // Two trailing defaulted arguments since the Nebenbeschäftigung reconfirmation (20261105090000): the employer
      // name and the optional confirmation flag. An older application that omits both still resolves.
      expect(rows[0].args.endsWith("p_short_term_employment_year integer, p_secondary_employer_name text, p_secondary_question_confirmed boolean")).toBe(true);
      expect(rows[0].defaults).toBe(2);
      expect(rows[0].secdef).toBe(true);
      expect(rows[0].config).toEqual(["search_path=\"\""]);
      expect(rows[0].acl).toMatch(/service_role=X/);
      expect(rows[0].acl).not.toMatch(/(^|[{,])=X/); // no PUBLIC grant
      expect(rows[0].acl).not.toMatch(/anon=|authenticated=/);
    });

    test("the other recreated functions still exist exactly once", async () => {
      const rows = await sql<{ proname: string; n: string }>(
        `select p.proname, count(*)::text as n
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public'
            and p.proname in ('update_employment', 'internal_employment_answers_complete',
                              'office_get_applicant_detail_v2', 'lohn_get_applicant_profile')
          group by p.proname order by p.proname`,
      );
      expect(rows).toEqual([
        { proname: "internal_employment_answers_complete", n: "1" },
        { proname: "lohn_get_applicant_profile", n: "1" },
        { proname: "office_get_applicant_detail_v2", n: "1" },
        { proname: "update_employment", n: "1" },
      ]);
    });

    test("the read RPCs return the new column", async () => {
      const rows = await sql<{ name: string; result: string }>(
        `select p.proname as name, pg_get_function_result(p.oid) as result
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname in ('office_get_applicant_detail_v2', 'lohn_get_applicant_profile')`,
      );
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row.result).toContain("secondary_employer_name text");
    });

    test("column privileges: service_role may read it, anon/authenticated may not", async () => {
      const [row] = await sql<{ s: boolean; a: boolean; u: boolean }>(
        `select has_column_privilege('service_role', 'public.applicant_profiles', 'secondary_employer_name', 'SELECT') as s,
                has_column_privilege('anon', 'public.applicant_profiles', 'secondary_employer_name', 'SELECT') as a,
                has_column_privilege('authenticated', 'public.applicant_profiles', 'secondary_employer_name', 'SELECT') as u`,
      );
      expect(row).toEqual({ s: true, a: false, u: false });
    });
  });

  describe("update_employment_v2 validation", () => {
    test("a typed Nebenbeschäftigung stores the trimmed name", async () => {
      const id = await newApplicant();
      expectRpcSuccess(
        await saveV2(id, { hasSecondaryEmployment: true, secondaryEmploymentType: "part_time", secondaryEmployerName: "  Nebenjob GmbH  " }),
      );
      expect(await stored(id)).toMatchObject({ has: true, type: "part_time", name: "Nebenjob GmbH" });
    });

    test.each([
      ["null", null],
      ["empty", ""],
      ["whitespace-only", "   "],
      ["101 characters", "a".repeat(101)],
    ])("a typed Nebenbeschäftigung with a %s name is refused (P0004) and changes nothing", async (_label, name) => {
      const id = await newApplicant();
      expectRpcSuccess(await saveV2(id, { hasSecondaryEmployment: false }));
      expectRpcError(
        await saveV2(id, { hasSecondaryEmployment: true, secondaryEmploymentType: "mini_job", secondaryEmployerName: name }),
        "P0004",
      );
      expect(await stored(id)).toMatchObject({ has: false, type: null, name: null });
    });

    test("exactly 100 characters is accepted", async () => {
      const id = await newApplicant();
      expectRpcSuccess(
        await saveV2(id, { hasSecondaryEmployment: true, secondaryEmploymentType: "short_term", secondaryEmployerName: "a".repeat(100) }),
      );
      expect((await stored(id)).name).toHaveLength(100);
    });

    test("changing between supported types keeps the entered name", async () => {
      const id = await newApplicant();
      expectRpcSuccess(
        await saveV2(id, { hasSecondaryEmployment: true, secondaryEmploymentType: "mini_job", secondaryEmployerName: "Nebenjob GmbH" }),
      );
      expectRpcSuccess(
        await saveV2(id, { hasSecondaryEmployment: true, secondaryEmploymentType: "other", secondaryEmploymentOther: "Freelance", secondaryEmployerName: "Nebenjob GmbH" }),
      );
      expect(await stored(id)).toMatchObject({ type: "other", other: "Freelance", name: "Nebenjob GmbH" });
    });

    test("switching to 'Nein' clears the stored name — also when a (malicious/stale) payload still carries one", async () => {
      const id = await newApplicant();
      expectRpcSuccess(
        await saveV2(id, { hasSecondaryEmployment: true, secondaryEmploymentType: "mini_job", secondaryEmployerName: "Nebenjob GmbH" }),
      );
      expectRpcSuccess(
        await saveV2(id, {
          hasSecondaryEmployment: false,
          secondaryEmploymentType: "mini_job",
          secondaryEmployerName: "Stale GmbH",
        }),
      );
      expect(await stored(id)).toEqual({ has: false, type: null, other: null, name: null });
    });

    test("a first save with 'Nein' and a supplied name never stores it", async () => {
      const id = await newApplicant();
      expectRpcSuccess(await saveV2(id, { hasSecondaryEmployment: false, secondaryEmployerName: "Injected GmbH" }));
      expect((await stored(id)).name).toBeNull();
    });

    test("an old hidden name does not satisfy a later typed save: the new value must be supplied again", async () => {
      const id = await newApplicant();
      expectRpcSuccess(
        await saveV2(id, { hasSecondaryEmployment: true, secondaryEmploymentType: "mini_job", secondaryEmployerName: "Alt GmbH" }),
      );
      expectRpcSuccess(await saveV2(id, { hasSecondaryEmployment: false }));
      expectRpcError(
        await saveV2(id, { hasSecondaryEmployment: true, secondaryEmploymentType: "mini_job", secondaryEmployerName: null }),
        "P0004",
      );
      expect((await stored(id)).name).toBeNull();
    });

    test("a Nebenbeschäftigung answer without a type is refused even with a name", async () => {
      const id = await newApplicant();
      expectRpcError(
        await saveV2(id, { hasSecondaryEmployment: true, secondaryEmploymentType: null, secondaryEmployerName: "Nebenjob GmbH" }),
        "P0004",
      );
    });

    test("full_time stays a valid enum value but is refused for new saves (v2 and the legacy v1 signature)", async () => {
      const id = await newApplicant();
      expectRpcError(
        await saveV2(id, { hasSecondaryEmployment: true, secondaryEmploymentType: "full_time", secondaryEmployerName: "Nebenjob GmbH" }),
        "P0004",
      );
      expectRpcError(
        await saveValidEmployment(client, id, { hasSecondaryEmployment: true, secondaryEmploymentType: "full_time" }),
        "P0004",
      );
      // The enum value itself is untouched (historical rows keep it).
      const [row] = await sql<{ ok: boolean }>(
        "select 'full_time'::public.secondary_employment_type_enum is not null as ok",
      );
      expect(row.ok).toBe(true);
    });

    test("an old caller that omits the new argument cannot bypass the rule: ok for 'Nein', refused for a typed answer", async () => {
      const id = await newApplicant();
      const base = {
        p_applicant_id: id,
        p_current_status: "job_seeking",
        p_other_current_status: null,
        p_desired_start_date: null,
        p_has_secondary_employment: false,
        p_secondary_employment_type: null,
        p_secondary_employment_other: null,
        p_apprenticeship_company_name: null,
        p_current_employer_name: null,
        p_current_employment_type: null,
        p_had_temp_agency_employment_18m: false,
        p_prior_agency_employer_name: null,
        p_prior_agency_from: null,
        p_prior_agency_to: null,
        p_prior_agency_client_name: null,
        p_had_short_term_employment_this_year: false,
        p_short_term_employment_days: null,
        p_short_term_employment_year: berlinTodayForTest().year,
      };
      expectRpcSuccess(await client.rpc("update_employment_v2", base));
      expectRpcError(
        await client.rpc("update_employment_v2", {
          ...base,
          p_has_secondary_employment: true,
          p_secondary_employment_type: "mini_job",
        }),
        "P0004",
      );
      expect(await stored(id)).toMatchObject({ has: false, name: null });
    });
  });

  describe("legacy update_employment (no employer argument)", () => {
    test("keeps the stored name while a typed Nebenbeschäftigung stays answered, clears it otherwise", async () => {
      const id = await newApplicant();
      expectRpcSuccess(
        await saveV2(id, { hasSecondaryEmployment: true, secondaryEmploymentType: "mini_job", secondaryEmployerName: "Nebenjob GmbH" }),
      );
      expectRpcSuccess(
        await saveValidEmployment(client, id, { hasSecondaryEmployment: true, secondaryEmploymentType: "part_time" }),
      );
      expect(await stored(id)).toMatchObject({ type: "part_time", name: "Nebenjob GmbH" });

      expectRpcSuccess(await saveValidEmployment(client, id, { hasSecondaryEmployment: false }));
      expect(await stored(id)).toMatchObject({ has: false, type: null, name: null });
    });

    test("A: changing another employment field while keeping the side-job answer preserves the name", async () => {
      const id = await newApplicant();
      expectRpcSuccess(
        await saveV2(id, { hasSecondaryEmployment: true, secondaryEmploymentType: "part_time", secondaryEmployerName: "Example GmbH" }),
      );
      expectRpcSuccess(
        await saveValidEmployment(client, id, {
          currentStatus: "job_seeking",
          desiredStartDate: "2027-03-01",
          hasSecondaryEmployment: true,
          secondaryEmploymentType: "part_time",
        }),
      );
      expect(await stored(id)).toMatchObject({ has: true, type: "part_time", name: "Example GmbH" });
    });

    test("B: a typed side job without a stored name stays incomplete after a legacy save (never becomes complete/submittable)", async () => {
      const id = await newApplicant();
      await sql(
        "update public.applicant_profiles set has_secondary_employment = true, secondary_employment_type = 'part_time' where applicant_id = $1",
        [id],
      );
      expectRpcSuccess(
        await saveValidEmployment(client, id, { hasSecondaryEmployment: true, secondaryEmploymentType: "part_time" }),
      );
      expect((await stored(id)).name).toBeNull();
      const [row] = await sql<{ ok: boolean }>("select public.internal_employment_answers_complete($1) as ok", [id]);
      expect(row.ok).toBe(false);
      expect(expectRpcError(await submit(id), "P0008").hint).toBe("employment_incomplete");
    });

    test("E: a submitted applicant is refused (P0003) and nothing changes", async () => {
      const id = await newApplicant();
      expectRpcSuccess(
        await saveV2(id, { hasSecondaryEmployment: true, secondaryEmploymentType: "part_time", secondaryEmployerName: "Example GmbH" }),
      );
      await sql("update public.applicants set status = 'submitted', submitted_at = now() where id = $1", [id]);
      expectRpcError(await saveValidEmployment(client, id, { hasSecondaryEmployment: false }), "P0003");
      expect(await stored(id)).toMatchObject({ has: true, type: "part_time", name: "Example GmbH" });
    });

    test("cannot produce a submittable typed Nebenbeschäftigung without a name: the gate refuses it", async () => {
      const id = await newApplicant();
      expectRpcSuccess(
        await saveValidEmployment(client, id, { hasSecondaryEmployment: true, secondaryEmploymentType: "mini_job" }),
      );
      expect((await stored(id)).name).toBeNull();
      const error = expectRpcError(await submit(id), "P0008");
      expect(error.hint).toBe("employment_incomplete");
    });
  });

  describe("table constraints (defense in depth against any other writer)", () => {
    test.each([
      ["a name while has_secondary_employment is false", "false, null, 'X GmbH'"],
      ["a name while has_secondary_employment is NULL", "null::boolean, null, 'X GmbH'"],
      ["a name without a type", "true, null, 'X GmbH'"],
      ["a blank name", "true, 'mini_job', '   '"],
      ["a 101-character name", `true, 'mini_job', '${"a".repeat(101)}'`],
    ])("rejects %s", async (_label, values) => {
      const id = await newApplicant();
      await expect(
        sql(
          `update public.applicant_profiles
              set (has_secondary_employment, secondary_employment_type, secondary_employer_name) =
                  (select a, b::public.secondary_employment_type_enum, c from (values (${values})) as t(a, b, c))
            where applicant_id = $1`,
          [id],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });
  });

  describe("historical rows (all have a NULL name) satisfy the constraints", () => {
    test.each([
      ["typed part_time, no name", "true, 'part_time'", "in_progress"],
      ["typed full_time, no name", "true, 'full_time'", "in_progress"],
      ["submitted, typed, no name", "true, 'mini_job'", "submitted"],
      ["submitted, full_time, no name", "true, 'full_time'", "submitted"],
      ["completed, typed, no name", "true, 'short_term'", "completed"],
      ["has_secondary false, no name", "false, null", "in_progress"],
      ["has_secondary NULL, no name", "null::boolean, null", "in_progress"],
    ])("%s", async (_label, values, status) => {
      const id = await newApplicant();
      await sql(
        `update public.applicant_profiles
            set (has_secondary_employment, secondary_employment_type) =
                (select a, b::public.secondary_employment_type_enum from (values (${values})) as t(a, b))
          where applicant_id = $1`,
        [id],
      );
      await sql("update public.applicants set status = $2::public.applicant_status_enum where id = $1", [id, status]);
      expect((await stored(id)).name).toBeNull();
    });
  });

  describe("completeness predicate and submission gate", () => {
    async function complete(id: string) {
      const [row] = await sql<{ ok: boolean }>("select public.internal_employment_answers_complete($1) as ok", [id]);
      return row.ok;
    }

    test("typed Nebenbeschäftigung: complete only with a non-blank name", async () => {
      const id = await newApplicant();
      expectRpcSuccess(
        await saveV2(id, { hasSecondaryEmployment: true, secondaryEmploymentType: "mini_job", secondaryEmployerName: "Nebenjob GmbH" }),
      );
      expect(await complete(id)).toBe(true);

      await sql("update public.applicant_profiles set secondary_employer_name = null where applicant_id = $1", [id]);
      expect(await complete(id)).toBe(false);
    });

    test("'Nein' is complete without a name; an in-progress row that predates the field is incomplete until the name is given", async () => {
      const id = await newApplicant();
      expect(await complete(id)).toBe(true);
      // Pre-migration shape: typed answer, no name column value.
      await sql(
        "update public.applicant_profiles set has_secondary_employment = true, secondary_employment_type = 'mini_job' where applicant_id = $1",
        [id],
      );
      expect(await complete(id)).toBe(false);
      await sql("update public.applicant_profiles set secondary_employer_name = 'Nebenjob GmbH' where applicant_id = $1", [id]);
      expect(await complete(id)).toBe(true);
    });

    test("the first submission is refused with employment_incomplete while the name is missing, and succeeds with it", async () => {
      const id = await newApplicant();
      await sql(
        "update public.applicant_profiles set has_secondary_employment = true, secondary_employment_type = 'part_time' where applicant_id = $1",
        [id],
      );
      const error = expectRpcError(await submit(id), "P0008");
      expect(error.hint).toBe("employment_incomplete");
      const [pending] = await sql<{ status: string }>("select status from public.applicants where id = $1", [id]);
      expect(pending.status).toBe("in_progress");

      expectRpcSuccess(
        await saveV2(id, { hasSecondaryEmployment: true, secondaryEmploymentType: "part_time", secondaryEmployerName: "Nebenjob GmbH" }),
      );
      expectRpcSuccess(await submit(id));
      const [done] = await sql<{ status: string }>("select status from public.applicants where id = $1", [id]);
      expect(done.status).toBe("submitted");
    });
  });

  describe("already submitted historical applicants", () => {
    async function submittedHistorical(status: "submitted" | "completed" | "archived") {
      const id = await newApplicant();
      // A historical row exactly as an earlier release left it: a full_time
      // Nebenbeschäftigung and no employer name (the column did not exist).
      await sql(
        `update public.applicant_profiles
            set has_secondary_employment = true, secondary_employment_type = 'full_time'
          where applicant_id = $1`,
        [id],
      );
      await sql(
        `update public.applicants
            set status = $2::public.applicant_status_enum, submitted_at = now(),
                completed_at = case when $2 = 'completed' then now() else null end
          where id = $1`,
        [id, status],
      );
      return id;
    }

    async function snapshot(id: string) {
      return sql(
        `select a.status::text, a.submitted_at, a.completed_at, to_jsonb(p) as profile
           from public.applicants a join public.applicant_profiles p on p.applicant_id = a.id where a.id = $1`,
        [id],
      );
    }

    test("a submitted applicant stays submitted and untouched (replay is idempotent, never P0008)", async () => {
      const id = await submittedHistorical("submitted");
      const before = await snapshot(id);
      expectRpcSuccess(await submit(id));
      expectRpcSuccess(await submit(id));
      expect(await snapshot(id)).toEqual(before);
    });

    test.each(["completed", "archived"] as const)("%s keeps the existing P0003 and is unchanged", async (status) => {
      const id = await submittedHistorical(status);
      const before = await snapshot(id);
      expectRpcError(await submit(id), "P0003");
      expect(await snapshot(id)).toEqual(before);
    });

    test("the Office read still returns the historical row (full_time kept, name NULL)", async () => {
      const id = await submittedHistorical("submitted");
      const rows = expectRpcSuccess(
        await client.rpc("office_get_applicant_detail_v2", { p_applicant_id: id, p_office_branch: "Mannheim" }),
      ) as Record<string, unknown>[];
      expect(rows[0]).toMatchObject({
        secondary_employment_type: "full_time",
        secondary_employer_name: null,
        has_secondary_employment: true,
      });
    });

    test("a save after submission is refused (P0003) and cannot add or change the name", async () => {
      const id = await submittedHistorical("submitted");
      expectRpcError(
        await saveV2(id, { hasSecondaryEmployment: true, secondaryEmploymentType: "mini_job", secondaryEmployerName: "Nach Absenden GmbH" }),
        "P0003",
      );
      expect(await stored(id)).toMatchObject({ type: "full_time", name: null });
    });

    test("a save that started before the submission committed waits on the profile lock and is then refused (T6/T7 lock order kept)", async () => {
      const id = await newApplicant();
      expectRpcSuccess(
        await saveV2(id, { hasSecondaryEmployment: true, secondaryEmploymentType: "mini_job", secondaryEmployerName: "Eingereicht GmbH" }),
      );
      const holder = await dbPool.connect();
      try {
        await holder.query("begin");
        // Same order as submit_applicant_onboarding: profile row, then applicants.
        await holder.query("select 1 from public.applicant_profiles where applicant_id = $1 for update", [id]);
        await holder.query("update public.applicants set status = 'submitted', submitted_at = now() where id = $1", [id]);

        let settled = false;
        const pending = saveV2(id, {
          hasSecondaryEmployment: true,
          secondaryEmploymentType: "part_time",
          secondaryEmployerName: "Nach Absenden GmbH",
        }).then((r) => {
          settled = true;
          return r;
        });
        await new Promise((r) => setTimeout(r, 750));
        expect(settled).toBe(false);

        await holder.query("commit");
        expectRpcError(await pending, "P0003");
      } finally {
        holder.release();
      }
      expect(await stored(id)).toMatchObject({ type: "mini_job", name: "Eingereicht GmbH" });
    });
  });
});
