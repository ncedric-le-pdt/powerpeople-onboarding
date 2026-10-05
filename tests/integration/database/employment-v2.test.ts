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
} from "../../helpers/applicant-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

// T1 (employment/Lohn database foundation): the new columns, the compatible
// old update_employment, update_employment_v2, the Berlin date helpers and
// the internal_employment_answers_complete predicate.
// Migrations: 20261017090000 / 20261017100000 / 20261017110000.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const NEW_COLUMNS = [
  "current_employer_name",
  "current_employment_type",
  "had_temp_agency_employment_18m",
  "prior_agency_employer_name",
  "prior_agency_from",
  "prior_agency_to",
  "prior_agency_client_name",
  "had_short_term_employment_this_year",
  "short_term_employment_days",
  "short_term_employment_year",
] as const;

describe.skipIf(!hasIsolatedTestEnvironment)("employment v2 foundation", { timeout: 60_000 }, () => {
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

  async function newApplicant(): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    return applicantId;
  }

  async function profile(applicantId: string): Promise<Record<string, unknown>> {
    const { data, error } = await client
      .from("applicant_profiles")
      .select(
        `current_status, other_current_status, apprenticeship_company_name, preferred_employment_type, weekly_hours, employment_priority, ${NEW_COLUMNS.join(", ")}`,
      )
      .eq("applicant_id", applicantId)
      .single();
    if (error) throw new Error(error.message);
    return data as unknown as Record<string, unknown>;
  }

  async function sql<T = unknown>(text: string, params: unknown[] = []): Promise<T[]> {
    return (await dbPool.query(text, params)).rows as T[];
  }

  const today = () => berlinTodayForTest();
  async function windowStart(todayIso: string): Promise<string> {
    return (await sql<{ d: string }>("select public.internal_prior_agency_window_start($1::date)::text as d", [todayIso]))[0].d;
  }
  async function shift(dateIso: string, days: number): Promise<string> {
    return (await sql<{ d: string }>("select ($1::date + $2::int)::text as d", [dateIso, days]))[0].d;
  }

  // ----------------------------------------------------------- schema

  describe("new columns and constraints", () => {
    test("a freshly created (and an old, all-NULL) applicant row has every new column NULL and satisfies every constraint", async () => {
      const applicantId = await newApplicant();
      const row = await profile(applicantId);
      for (const column of NEW_COLUMNS) expect(row[column]).toBeNull();

      // Existing unrelated updates keep working against the new constraints.
      await sql("update public.applicant_profiles set city = 'Berlin' where applicant_id = $1", [applicantId]);
      const { rows } = await dbPool.query(
        `select conname from pg_constraint
         where conrelid = 'public.applicant_profiles'::regclass and contype = 'c' and convalidated
           and conname like any (array['applicant_profiles_current_employer%','applicant_profiles_prior_agency%','applicant_profiles_short_term%'])
         order by conname`,
      );
      expect(rows.map((r) => r.conname)).toEqual([
        "applicant_profiles_current_employer_name_valid",
        "applicant_profiles_prior_agency_consistent",
        "applicant_profiles_prior_agency_period_order",
        "applicant_profiles_short_term_consistent",
        "applicant_profiles_short_term_days_range",
        "applicant_profiles_short_term_year_range",
      ]);
    });

    test("working_student exists in current_status_enum after employed; current_employment_type_enum has exactly full_time/part_time", async () => {
      const status = await sql<{ e: string }>("select unnest(enum_range(null::public.current_status_enum))::text as e");
      expect(status.map((r) => r.e)).toEqual([
        "school_student",
        "university_student",
        "apprentice",
        "employed",
        "working_student",
        "job_seeking",
        "other",
      ]);
      const type = await sql<{ e: string }>("select unnest(enum_range(null::public.current_employment_type_enum))::text as e");
      expect(type.map((r) => r.e)).toEqual(["full_time", "part_time"]);
    });

    test.each([
      [
        "prior-agency details without the boolean",
        "update public.applicant_profiles set prior_agency_employer_name = 'X' where applicant_id = $1",
      ],
      [
        "had_temp_agency = true with missing details",
        "update public.applicant_profiles set had_temp_agency_employment_18m = true where applicant_id = $1",
      ],
      [
        "from after to",
        `update public.applicant_profiles set had_temp_agency_employment_18m = true, prior_agency_employer_name = 'A',
           prior_agency_client_name = 'B', prior_agency_from = '2026-02-01', prior_agency_to = '2026-01-01' where applicant_id = $1`,
      ],
      [
        "short-term year without the boolean",
        "update public.applicant_profiles set short_term_employment_year = 2026 where applicant_id = $1",
      ],
      [
        "short-term Ja without days",
        "update public.applicant_profiles set had_short_term_employment_this_year = true, short_term_employment_year = 2026 where applicant_id = $1",
      ],
      [
        "short-term Nein with days",
        `update public.applicant_profiles set had_short_term_employment_this_year = false, short_term_employment_year = 2026,
           short_term_employment_days = 3 where applicant_id = $1`,
      ],
      [
        "days = 0",
        `update public.applicant_profiles set had_short_term_employment_this_year = true, short_term_employment_year = 2026,
           short_term_employment_days = 0 where applicant_id = $1`,
      ],
      [
        "days = 367",
        `update public.applicant_profiles set had_short_term_employment_this_year = true, short_term_employment_year = 2026,
           short_term_employment_days = 367 where applicant_id = $1`,
      ],
      [
        "blank employer name",
        "update public.applicant_profiles set current_employer_name = '   ' where applicant_id = $1",
      ],
      [
        "invalid employment type",
        "update public.applicant_profiles set current_employment_type = 'minijob' where applicant_id = $1",
      ],
    ])("the database rejects %s", async (_name, statement) => {
      const applicantId = await newApplicant();
      await expect(dbPool.query(statement, [applicantId])).rejects.toThrow();
    });
  });

  // ------------------------------------------------ old update_employment

  describe("old update_employment (exact old signature, still used by the deployed application)", () => {
    test("still works and leaves the new columns untouched for non-employer statuses", async () => {
      const applicantId = await newApplicant();
      expectRpcSuccess(await saveValidEmployment(client, applicantId, { currentStatus: "job_seeking" }));
      const row = await profile(applicantId);
      expect(row.current_status).toBe("job_seeking");
      for (const column of NEW_COLUMNS) expect(row[column]).toBeNull();
    });

    test("still validates exactly as before (other / apprentice / secondary requirements)", async () => {
      const applicantId = await newApplicant();
      expectRpcError(await saveValidEmployment(client, applicantId, { currentStatus: "other" }), "P0004");
      expectRpcError(await saveValidEmployment(client, applicantId, { currentStatus: "apprentice" }), "P0004");
      expectRpcError(
        await saveValidEmployment(client, applicantId, { hasSecondaryEmployment: true, secondaryEmploymentType: null }),
        "P0004",
      );
      expectRpcSuccess(
        await saveValidEmployment(client, applicantId, { currentStatus: "apprentice", apprenticeshipCompanyName: "Azubi AG" }),
      );
      expect((await profile(applicantId)).apprenticeship_company_name).toBe("Azubi AG");
    });

    test("refuses working_student (the old application cannot collect its employer)", async () => {
      const applicantId = await newApplicant();
      expectRpcError(await saveValidEmployment(client, applicantId, { currentStatus: "working_student" }), "P0004");
    });

    test("an 'employed' save keeps the stored employer/type; any other status clears them (no stale new data)", async () => {
      const applicantId = await newApplicant();
      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { currentEmployerName: "Alt GmbH", currentEmploymentType: "part_time" }));
      expectRpcSuccess(await saveValidEmployment(client, applicantId, { currentStatus: "employed" }));
      let row = await profile(applicantId);
      expect(row.current_employer_name).toBe("Alt GmbH");
      expect(row.current_employment_type).toBe("part_time");

      expectRpcSuccess(await saveValidEmployment(client, applicantId, { currentStatus: "job_seeking" }));
      row = await profile(applicantId);
      expect(row.current_employer_name).toBeNull();
      expect(row.current_employment_type).toBeNull();
    });

    test("a working_student row written by v2 is cleaned by an old-application status change", async () => {
      const applicantId = await newApplicant();
      expectRpcSuccess(
        await saveValidEmploymentV2(client, applicantId, {
          currentStatus: "working_student",
          currentEmployerName: "Werk GmbH",
          currentEmploymentType: null,
        }),
      );
      expectRpcSuccess(await saveValidEmployment(client, applicantId, { currentStatus: "university_student" }));
      const row = await profile(applicantId);
      expect(row.current_employer_name).toBeNull();
      expect(row.current_employment_type).toBeNull();
    });

    test("legacy columns and the in-progress guard are unchanged", async () => {
      const applicantId = await newApplicant();
      await sql(
        "update public.applicant_profiles set preferred_employment_type = 'minijob', weekly_hours = 12.5, employment_priority = 'secondary' where applicant_id = $1",
        [applicantId],
      );
      expectRpcSuccess(await saveValidEmployment(client, applicantId, { currentStatus: "job_seeking" }));
      const row = await profile(applicantId);
      expect(row.preferred_employment_type).toBe("minijob");
      expect(Number(row.weekly_hours)).toBe(12.5);
      expect(row.employment_priority).toBe("secondary");

      await sql("update public.applicants set status = 'submitted' where id = $1", [applicantId]);
      expectRpcError(await saveValidEmployment(client, applicantId, { currentStatus: "job_seeking" }), "P0003");
    });
  });

  // ------------------------------------------------------ Berlin date

  describe("Berlin date helpers", () => {
    test.each([
      ["2026-12-31T22:59:59Z", "2026-12-31"], // 23:59:59 CET
      ["2026-12-31T23:00:00Z", "2027-01-01"], // 00:00 CET on 1 January
      ["2026-12-31T23:30:00Z", "2027-01-01"], // UTC still says 2026
      ["2027-01-01T00:30:00Z", "2027-01-01"],
      ["2026-03-28T22:59:59Z", "2026-03-28"], // before CET -> CEST
      ["2026-03-28T23:00:00Z", "2026-03-29"], // 00:00 CET on the DST day
      ["2026-03-29T00:30:00Z", "2026-03-29"], // 01:30 CET, hour before the switch
      ["2026-10-24T21:59:59Z", "2026-10-24"], // 23:59:59 CEST
      ["2026-10-24T22:00:00Z", "2026-10-25"], // 00:00 CEST on the DST end day
      ["2026-10-25T22:59:59Z", "2026-10-25"], // 23:59:59 CET
      ["2026-10-25T23:00:00Z", "2026-10-26"],
      ["2028-02-28T23:30:00Z", "2028-02-29"], // leap day
    ])("internal_berlin_date(%s) = %s", async (instant, expected) => {
      const rows = await sql<{ d: string }>("select public.internal_berlin_date($1::timestamptz)::text as d", [instant]);
      expect(rows[0].d).toBe(expected);
    });

    test("internal_berlin_today() equals the independently computed Berlin date", async () => {
      const before = berlinTodayForTest().iso;
      const rows = await sql<{ d: string }>("select public.internal_berlin_today()::text as d");
      const after = berlinTodayForTest().iso;
      expect([before, after]).toContain(rows[0].d);
    });

    test.each([
      ["2026-08-31", "2025-02-28"], // month-end clamp
      ["2025-08-29", "2024-02-29"], // lands on a leap day
      ["2025-08-30", "2024-02-29"], // clamps to the leap day
      ["2025-08-31", "2024-02-29"],
      ["2026-03-31", "2024-09-30"],
      ["2026-10-31", "2025-04-30"],
      ["2026-02-28", "2024-08-28"],
      ["2024-02-29", "2022-08-29"], // today is a leap day
      ["2026-01-01", "2024-07-01"], // year boundary
      ["2027-01-01", "2025-07-01"],
      ["2026-07-15", "2025-01-15"],
    ])("window start of %s is %s", async (todayIso, expected) => {
      expect(await windowStart(todayIso)).toBe(expected);
    });
  });

  // ------------------------------------------------ update_employment_v2

  describe("update_employment_v2", () => {
    test("Hauptbeschäftigung (employed) requires employer and Vollzeit/Teilzeit and stores both", async () => {
      const applicantId = await newApplicant();
      expectRpcError(await saveValidEmploymentV2(client, applicantId, { currentEmployerName: null }), "P0004");
      expectRpcError(await saveValidEmploymentV2(client, applicantId, { currentEmployerName: "   " }), "P0004");
      expectRpcError(await saveValidEmploymentV2(client, applicantId, { currentEmploymentType: null }), "P0004");
      expectRpcError(await saveValidEmploymentV2(client, applicantId, { currentEmploymentType: "minijob" }), "P0004");
      expectRpcError(await saveValidEmploymentV2(client, applicantId, { currentEmployerName: "x".repeat(101) }), "P0004");

      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { currentEmployerName: "  Beispiel GmbH  ", currentEmploymentType: "part_time" }));
      const row = await profile(applicantId);
      expect(row.current_status).toBe("employed");
      expect(row.current_employer_name).toBe("Beispiel GmbH");
      expect(row.current_employment_type).toBe("part_time");
    });

    test("working_student requires the employer and forces the type to NULL", async () => {
      const applicantId = await newApplicant();
      expectRpcError(
        await saveValidEmploymentV2(client, applicantId, { currentStatus: "working_student", currentEmployerName: null }),
        "P0004",
      );
      expectRpcSuccess(
        await saveValidEmploymentV2(client, applicantId, {
          currentStatus: "working_student",
          currentEmployerName: "Werk GmbH",
          currentEmploymentType: "full_time",
        }),
      );
      const row = await profile(applicantId);
      expect(row.current_status).toBe("working_student");
      expect(row.current_employer_name).toBe("Werk GmbH");
      expect(row.current_employment_type).toBeNull();
    });

    test.each(["school_student", "university_student", "job_seeking"])(
      "%s clears employer and type even if the caller still sends them",
      async (status) => {
        const applicantId = await newApplicant();
        expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, {}));
        expectRpcSuccess(
          await saveValidEmploymentV2(client, applicantId, {
            currentStatus: status,
            currentEmployerName: "Stale GmbH",
            currentEmploymentType: "full_time",
          }),
        );
        const row = await profile(applicantId);
        expect(row.current_status).toBe(status);
        expect(row.current_employer_name).toBeNull();
        expect(row.current_employment_type).toBeNull();
      },
    );

    test("apprentice behavior is unchanged (company name required, stored; employer/type cleared)", async () => {
      const applicantId = await newApplicant();
      expectRpcError(await saveValidEmploymentV2(client, applicantId, { currentStatus: "apprentice" }), "P0004");
      expectRpcSuccess(
        await saveValidEmploymentV2(client, applicantId, {
          currentStatus: "apprentice",
          apprenticeshipCompanyName: "Azubi AG",
          currentEmployerName: "Stale GmbH",
        }),
      );
      const row = await profile(applicantId);
      expect(row.apprenticeship_company_name).toBe("Azubi AG");
      expect(row.current_employer_name).toBeNull();
    });

    test("existing rules are preserved: other-status text, secondary employment, legacy columns, current_step, in-progress guard", async () => {
      const applicantId = await newApplicant();
      expectRpcError(await saveValidEmploymentV2(client, applicantId, { currentStatus: "other" }), "P0004");
      expectRpcError(
        await saveValidEmploymentV2(client, applicantId, { hasSecondaryEmployment: true, secondaryEmploymentType: null }),
        "P0004",
      );
      expectRpcError(
        await saveValidEmploymentV2(client, applicantId, {
          hasSecondaryEmployment: true,
          secondaryEmploymentType: "other",
          secondaryEmploymentOther: " ",
        }),
        "P0004",
      );
      await sql("update public.applicant_profiles set weekly_hours = 20, employment_priority = 'primary' where applicant_id = $1", [applicantId]);
      expectRpcSuccess(
        await saveValidEmploymentV2(client, applicantId, {
          currentStatus: "other",
          otherCurrentStatus: "Rentner",
          hasSecondaryEmployment: true,
          secondaryEmploymentType: "mini_job",
          desiredStartDate: "2031-01-01",
        }),
      );
      const row = await profile(applicantId);
      expect(row).toMatchObject({
        current_status: "other",
        other_current_status: "Rentner",
        employment_priority: "primary",
      });
      expect(Number(row.weekly_hours)).toBe(20);
      expect(row.current_employer_name).toBeNull();
      const { rows } = await dbPool.query("select current_step from public.applicants where id = $1", [applicantId]);
      expect(rows[0].current_step).toBeGreaterThanOrEqual(4);

      await sql("update public.applicants set status = 'submitted' where id = $1", [applicantId]);
      expectRpcError(await saveValidEmploymentV2(client, applicantId, {}), "P0003");
      expectRpcError(await saveValidEmploymentV2(client, "00000000-0000-0000-0000-000000000000", {}), "P0002");
    });

    describe("Vorbeschäftigung", () => {
      const detail = (overrides: Record<string, unknown> = {}) => ({
        hadTempAgencyEmployment18m: true,
        priorAgencyEmployerName: "Zeitarbeit AG",
        priorAgencyClientName: "Kunde GmbH",
        ...overrides,
      });

      test("Nein stores false and clears every detail field", async () => {
        const applicantId = await newApplicant();
        expectRpcSuccess(
          await saveValidEmploymentV2(client, applicantId, {
            ...detail({ priorAgencyFrom: today().iso, priorAgencyTo: today().iso }),
          }),
        );
        expectRpcSuccess(
          await saveValidEmploymentV2(client, applicantId, {
            hadTempAgencyEmployment18m: false,
            priorAgencyEmployerName: "Stale",
            priorAgencyFrom: today().iso,
            priorAgencyTo: today().iso,
            priorAgencyClientName: "Stale",
          }),
        );
        const row = await profile(applicantId);
        expect(row.had_temp_agency_employment_18m).toBe(false);
        for (const column of ["prior_agency_employer_name", "prior_agency_from", "prior_agency_to", "prior_agency_client_name"]) {
          expect(row[column]).toBeNull();
        }
      });

      test("the answer itself is required", async () => {
        const applicantId = await newApplicant();
        expectRpcError(await saveValidEmploymentV2(client, applicantId, { hadTempAgencyEmployment18m: null }), "P0004");
      });

      test("Ja with complete details is stored (trimmed)", async () => {
        const applicantId = await newApplicant();
        const to = today().iso;
        const from = await shift(to, -30);
        expectRpcSuccess(
          await saveValidEmploymentV2(client, applicantId, detail({ priorAgencyEmployerName: "  Zeitarbeit AG ", priorAgencyFrom: from, priorAgencyTo: to })),
        );
        const row = await profile(applicantId);
        expect(row).toMatchObject({
          had_temp_agency_employment_18m: true,
          prior_agency_employer_name: "Zeitarbeit AG",
          prior_agency_client_name: "Kunde GmbH",
          prior_agency_from: from,
          prior_agency_to: to,
        });
      });

      test.each([
        ["employer name", { priorAgencyEmployerName: null }],
        ["blank employer name", { priorAgencyEmployerName: "  " }],
        ["client name", { priorAgencyClientName: null }],
        ["von", { priorAgencyFrom: null }],
        ["bis", { priorAgencyTo: null }],
      ])("Ja with a missing %s is rejected", async (_name, patch) => {
        const applicantId = await newApplicant();
        const to = today().iso;
        const from = await shift(to, -10);
        expectRpcError(
          await saveValidEmploymentV2(client, applicantId, detail({ priorAgencyFrom: from, priorAgencyTo: to, ...patch })),
          "P0004",
        );
      });

      test("von after bis is rejected; von = bis is accepted", async () => {
        const applicantId = await newApplicant();
        const to = today().iso;
        expectRpcError(
          await saveValidEmploymentV2(client, applicantId, detail({ priorAgencyFrom: await shift(to, 0), priorAgencyTo: await shift(to, -1) })),
          "P0004",
        );
        expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, detail({ priorAgencyFrom: to, priorAgencyTo: to })));
      });

      test("bis today is accepted, bis tomorrow (Berlin) is rejected", async () => {
        const applicantId = await newApplicant();
        const to = today().iso;
        expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, detail({ priorAgencyFrom: await shift(to, -5), priorAgencyTo: to })));
        const tomorrow = await shift(to, 1);
        expectRpcError(await saveValidEmploymentV2(client, applicantId, detail({ priorAgencyFrom: to, priorAgencyTo: tomorrow })), "P0004");
      });

      test("exact 18-month boundary: bis on the window start is accepted, one day earlier is rejected", async () => {
        const applicantId = await newApplicant();
        const start = await windowStart(today().iso);
        // Even a von far before the window is fine as long as the period overlaps it.
        const longAgo = await shift(start, -400);
        expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, detail({ priorAgencyFrom: longAgo, priorAgencyTo: start })));
        expect((await profile(applicantId)).prior_agency_to).toBe(start);

        const dayBefore = await shift(start, -1);
        expectRpcError(await saveValidEmploymentV2(client, applicantId, detail({ priorAgencyFrom: longAgo, priorAgencyTo: dayBefore })), "P0004");
        // bis the day after the start is inside the window.
        expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, detail({ priorAgencyFrom: longAgo, priorAgencyTo: await shift(start, 1) })));
      });
    });

    describe("Kurzfristige Beschäftigung", () => {
      test("the answer and its year are required", async () => {
        const applicantId = await newApplicant();
        expectRpcError(await saveValidEmploymentV2(client, applicantId, { hadShortTermEmploymentThisYear: null }), "P0004");
        expectRpcError(await saveValidEmploymentV2(client, applicantId, { shortTermEmploymentYear: null }), "P0004");
      });

      test("Nein stores false with the current Berlin year and NULL days", async () => {
        const applicantId = await newApplicant();
        expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { hadShortTermEmploymentThisYear: false, shortTermEmploymentDays: 9 }));
        const row = await profile(applicantId);
        expect(row.had_short_term_employment_this_year).toBe(false);
        expect(row.short_term_employment_year).toBe(today().year);
        expect(row.short_term_employment_days).toBeNull();
      });

      test("Ja stores the days and the current Berlin year", async () => {
        const applicantId = await newApplicant();
        expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { hadShortTermEmploymentThisYear: true, shortTermEmploymentDays: 42 }));
        const row = await profile(applicantId);
        expect(row.had_short_term_employment_this_year).toBe(true);
        expect(row.short_term_employment_days).toBe(42);
        expect(row.short_term_employment_year).toBe(today().year);
      });

      test.each([null, 0, -3, 367])("Ja with days = %s is rejected", async (days) => {
        const applicantId = await newApplicant();
        expectRpcError(
          await saveValidEmploymentV2(client, applicantId, { hadShortTermEmploymentThisYear: true, shortTermEmploymentDays: days }),
          "P0004",
        );
      });

      test("1 and 366 days are accepted (technical bounds)", async () => {
        const applicantId = await newApplicant();
        expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { hadShortTermEmploymentThisYear: true, shortTermEmploymentDays: 1 }));
        expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { hadShortTermEmploymentThisYear: true, shortTermEmploymentDays: 366 }));
      });

      test.each([-1, 1])("a year %i away from the current Berlin year is rejected with P0006 / year_changed and writes nothing", async (delta) => {
        const applicantId = await newApplicant();
        const result = await saveValidEmploymentV2(client, applicantId, {
          currentStatus: "job_seeking",
          shortTermEmploymentYear: today().year + delta,
        });
        const error = expectRpcError(result, "P0006");
        expect(error.hint).toBe("year_changed");
        expect((await profile(applicantId)).current_status).toBeNull(); // the whole save was refused
      });
    });
  });

  // ----------------------------------- internal_employment_answers_complete

  describe("internal_employment_answers_complete", () => {
    async function complete(applicantId: string, pinnedToday?: string): Promise<boolean> {
      const rows = pinnedToday
        ? await sql<{ ok: boolean }>("select public.internal_employment_answers_complete($1, $2::date) as ok", [applicantId, pinnedToday])
        : await sql<{ ok: boolean }>("select public.internal_employment_answers_complete($1) as ok", [applicantId]);
      return rows[0].ok;
    }

    test("a fresh applicant and a legacy-complete applicant (no new answers) are incomplete — but nothing is rejected by the predicate itself", async () => {
      const applicantId = await newApplicant();
      expect(await complete(applicantId)).toBe(false);
      await completeEuApplicantProfile(client, applicantId); // saves employment through the OLD RPC
      expect(await complete(applicantId)).toBe(false);
      const { rows } = await dbPool.query("select status from public.applicants where id = $1", [applicantId]);
      expect(rows[0].status).toBe("in_progress"); // creating/using the predicate invalidates nobody
    });

    test("unknown applicant is incomplete", async () => {
      expect(await complete("00000000-0000-0000-0000-000000000000")).toBe(false);
    });

    test("complete for Hauptbeschäftigung, Werkstudent, apprentice and other statuses", async () => {
      const applicantId = await newApplicant();
      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, {}));
      expect(await complete(applicantId)).toBe(true);
      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { currentStatus: "working_student", currentEmployerName: "Werk" }));
      expect(await complete(applicantId)).toBe(true);
      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { currentStatus: "apprentice", apprenticeshipCompanyName: "Azubi AG" }));
      expect(await complete(applicantId)).toBe(true);
      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { currentStatus: "job_seeking" }));
      expect(await complete(applicantId)).toBe(true);
    });

    test("complete with Vorbeschäftigung Ja and short-term Ja", async () => {
      const applicantId = await newApplicant();
      const to = today().iso;
      expectRpcSuccess(
        await saveValidEmploymentV2(client, applicantId, {
          hadTempAgencyEmployment18m: true,
          priorAgencyEmployerName: "ZA AG",
          priorAgencyClientName: "Kunde",
          priorAgencyFrom: await shift(to, -20),
          priorAgencyTo: to,
          hadShortTermEmploymentThisYear: true,
          shortTermEmploymentDays: 12,
        }),
      );
      expect(await complete(applicantId)).toBe(true);
    });

    test.each([
      ["Hauptbeschäftigung without employer", "update public.applicant_profiles set current_employer_name = null where applicant_id = $1"],
      ["Hauptbeschäftigung without type", "update public.applicant_profiles set current_employment_type = null where applicant_id = $1"],
      ["no Vorbeschäftigung answer", "update public.applicant_profiles set had_temp_agency_employment_18m = null where applicant_id = $1"],
      [
        "no short-term answer",
        "update public.applicant_profiles set had_short_term_employment_this_year = null, short_term_employment_year = null where applicant_id = $1",
      ],
      ["no secondary-employment answer", "update public.applicant_profiles set has_secondary_employment = null where applicant_id = $1"],
    ])("incomplete: %s", async (_name, statement) => {
      const applicantId = await newApplicant();
      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, {}));
      await sql(statement, [applicantId]);
      expect(await complete(applicantId)).toBe(false);
    });

    test("Werkstudent without employer is incomplete", async () => {
      const applicantId = await newApplicant();
      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { currentStatus: "working_student", currentEmployerName: "Werk" }));
      await sql("update public.applicant_profiles set current_employer_name = null where applicant_id = $1", [applicantId]);
      expect(await complete(applicantId)).toBe(false);
    });

    test("Vorbeschäftigung Ja missing a conditional field is incomplete", async () => {
      const applicantId = await newApplicant();
      const to = today().iso;
      expectRpcSuccess(
        await saveValidEmploymentV2(client, applicantId, {
          hadTempAgencyEmployment18m: true,
          priorAgencyEmployerName: "ZA AG",
          priorAgencyClientName: "Kunde",
          priorAgencyFrom: await shift(to, -20),
          priorAgencyTo: to,
        }),
      );
      expect(await complete(applicantId)).toBe(true);
      // The CHECK forbids a half-filled Ja row, so simulate a pinned earlier "today": bis would lie in the future.
      expect(await complete(applicantId, await shift(to, -1))).toBe(false);
    });

    test("a stale short-term year (December answer, January resume) is incomplete; the stored row is not rewritten", async () => {
      const applicantId = await newApplicant();
      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { hadShortTermEmploymentThisYear: true, shortTermEmploymentDays: 5 }));
      const year = today().year;
      expect(await complete(applicantId, `${year}-12-31`)).toBe(true);
      expect(await complete(applicantId, `${year + 1}-01-01`)).toBe(false);
      const row = await profile(applicantId);
      expect(row.short_term_employment_year).toBe(year);
      expect(row.short_term_employment_days).toBe(5);
    });

    test("the 18-month window is NOT re-checked: an answer valid when saved stays complete as time passes", async () => {
      const applicantId = await newApplicant();
      const to = today().iso;
      expectRpcSuccess(
        await saveValidEmploymentV2(client, applicantId, {
          hadTempAgencyEmployment18m: true,
          priorAgencyEmployerName: "ZA AG",
          priorAgencyClientName: "Kunde",
          priorAgencyFrom: await shift(await windowStart(to), -50),
          priorAgencyTo: await windowStart(to), // valid today, outside the window tomorrow
        }),
      );
      const tomorrow = await shift(to, 1);
      // Same year, so only the window could have failed it.
      if (Number(tomorrow.slice(0, 4)) === today().year) {
        expect(await complete(applicantId, tomorrow)).toBe(true);
      }
    });
  });
});
