import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  berlinTodayForTest,
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidEmploymentV2,
  type EmploymentV2Overrides,
} from "../../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../../helpers/rpc";

// T2: the Review-guidance helper isEmploymentAnswersComplete must agree
// with the T1 database predicate internal_employment_answers_complete for
// the same stored row and the same pinned Berlin "today". The stored row
// is read through the real loadEmploymentDraft (so the T2 column
// selection/mapping is exercised against the real schema too).

vi.mock("server-only", () => ({}));

let testClient: SupabaseClient;
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => testClient,
}));

const { loadEmploymentDraft } = await import("@/lib/applicants/profile-service");
const { isEmploymentAnswersComplete, employmentNeedsRevisitToday } = await import("@/lib/onboarding/employment-answers");
const { priorAgencyWindowStart } = await import("@/lib/utils/berlin-date");

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)(
  "employment answers completeness: TypeScript twin vs database predicate",
  { timeout: 120_000 },
  () => {
    let dbPool: Pool;
    const tracker = new TestApplicantTracker();

    beforeAll(() => {
      testClient = createTestServiceRoleClient();
      dbPool = createTestDatabasePool();
    });

    afterEach(async () => {
      await tracker.cleanup(testClient, dbPool);
    });

    async function sql<T = unknown>(text: string, params: unknown[] = []): Promise<T[]> {
      return (await dbPool.query(text, params)).rows as T[];
    }

    async function shift(dateIso: string, days: number): Promise<string> {
      return (await sql<{ d: string }>("select ($1::date + $2::int)::text as d", [dateIso, days]))[0].d;
    }

    async function newApplicant(): Promise<string> {
      const { applicantId } = await createSyntheticApplicant(testClient);
      tracker.track(applicantId);
      return applicantId;
    }

    async function expectParity(applicantId: string, pinnedTodays: string[]): Promise<boolean[]> {
      const draft = await loadEmploymentDraft(applicantId);
      expect(draft).not.toBeNull();
      const results: boolean[] = [];
      for (const pinned of pinnedTodays) {
        const rows = await sql<{ ok: boolean }>(
          "select public.internal_employment_answers_complete($1, $2::date) as ok",
          [applicantId, pinned],
        );
        expect({ pinned, ts: isEmploymentAnswersComplete(draft!, pinned) }).toEqual({
          pinned,
          ts: rows[0].ok,
        });
        results.push(rows[0].ok);
      }
      return results;
    }

    const today = berlinTodayForTest();
    const year = today.year;
    const pinnedTodays = async () => [
      today.iso,
      await shift(today.iso, -1),
      `${year}-12-31`,
      `${year + 1}-01-01`,
      `${year - 1}-12-31`,
    ];

    test("fresh applicant and legacy-complete applicant (old RPC only)", async () => {
      const fresh = await newApplicant();
      expect(await expectParity(fresh, await pinnedTodays())).toEqual([false, false, false, false, false]);

      const legacy = await newApplicant();
      await completeEuApplicantProfile(testClient, legacy);
      expect(await expectParity(legacy, await pinnedTodays())).toEqual([false, false, false, false, false]);
    });

    const savedScenarios: [string, () => Promise<EmploymentV2Overrides>][] = [
      ["Hauptbeschäftigung Vollzeit, all Nein", async () => ({})],
      ["Hauptbeschäftigung Teilzeit", async () => ({ currentEmploymentType: "part_time" })],
      ["Werkstudent", async () => ({ currentStatus: "working_student", currentEmployerName: "Werk GmbH" })],
      ["apprentice", async () => ({ currentStatus: "apprentice", apprenticeshipCompanyName: "Azubi AG" })],
      ["other", async () => ({ currentStatus: "other", otherCurrentStatus: "Praktikum" })],
      ["job_seeking with secondary employment", async () => ({
        currentStatus: "job_seeking",
        hasSecondaryEmployment: true,
        secondaryEmploymentType: "short_term",
      })],
      ["short-term Ja", async () => ({ hadShortTermEmploymentThisYear: true, shortTermEmploymentDays: 30 })],
      ["Vorbeschäftigung Ja ending today", async () => ({
        hadTempAgencyEmployment18m: true,
        priorAgencyEmployerName: "ZA AG",
        priorAgencyClientName: "Kunde",
        priorAgencyFrom: await shift(today.iso, -40),
        priorAgencyTo: today.iso,
      })],
    ];

    test.each(savedScenarios)("saved via update_employment_v2: %s", async (_name, overrides) => {
      const applicantId = await newApplicant();
      expectRpcSuccess(await saveValidEmploymentV2(testClient, applicantId, await overrides()));
      const results = await expectParity(applicantId, await pinnedTodays());
      // Complete today; the year-bound short-term answer is stale in the next/previous year.
      expect(results[0]).toBe(true);
      expect(results[3]).toBe(false);
      expect(results[4]).toBe(false);
    });

    test.each([
      ["employed without employer", "update public.applicant_profiles set current_employer_name = null where applicant_id = $1"],
      ["employed without type", "update public.applicant_profiles set current_employment_type = null where applicant_id = $1"],
      ["no Vorbeschäftigung answer", "update public.applicant_profiles set had_temp_agency_employment_18m = null where applicant_id = $1"],
      [
        "no short-term answer",
        "update public.applicant_profiles set had_short_term_employment_this_year = null, short_term_employment_year = null where applicant_id = $1",
      ],
      ["stale short-term year", "update public.applicant_profiles set short_term_employment_year = short_term_employment_year - 1 where applicant_id = $1"],
      ["no secondary-employment answer", "update public.applicant_profiles set has_secondary_employment = null where applicant_id = $1"],
      ["no current status", "update public.applicant_profiles set current_status = null where applicant_id = $1"],
      [
        "working_student without employer",
        "update public.applicant_profiles set current_status = 'working_student', current_employment_type = null, current_employer_name = null where applicant_id = $1",
      ],
      [
        "apprentice without company",
        "update public.applicant_profiles set current_status = 'apprentice', current_employer_name = null, current_employment_type = null, apprenticeship_company_name = '  ' where applicant_id = $1",
      ],
    ])("mutated row: %s", async (_name, statement) => {
      const applicantId = await newApplicant();
      expectRpcSuccess(await saveValidEmploymentV2(testClient, applicantId, {}));
      await sql(statement, [applicantId]);
      const results = await expectParity(applicantId, await pinnedTodays());
      expect(results[0]).toBe(false);
    });

    // Nebenbeschäftigung employer / training company: the typed answer needs
    // a non-blank name in both the database predicate and the TypeScript twin.
    describe("secondary employer name", () => {
      const typed: EmploymentV2Overrides = {
        hasSecondaryEmployment: true,
        secondaryEmploymentType: "mini_job",
        secondaryEmployerName: "Nebenjob GmbH",
      };

      test("saved with a name: complete; name removed (pre-field shape): incomplete in both", async () => {
        const id = await newApplicant();
        expectRpcSuccess(await saveValidEmploymentV2(testClient, id, typed));
        expect((await expectParity(id, await pinnedTodays()))[0]).toBe(true);

        await sql("update public.applicant_profiles set secondary_employer_name = null where applicant_id = $1", [id]);
        expect(await expectParity(id, await pinnedTodays())).toEqual([false, false, false, false, false]);
      });

      test("'Nein' is complete without a name", async () => {
        const id = await newApplicant();
        expectRpcSuccess(await saveValidEmploymentV2(testClient, id, { hasSecondaryEmployment: false }));
        expect((await expectParity(id, await pinnedTodays()))[0]).toBe(true);
      });

      test("a historical full_time type with a name is complete in both (the type itself is no longer judged)", async () => {
        const id = await newApplicant();
        expectRpcSuccess(await saveValidEmploymentV2(testClient, id, typed));
        await sql(
          "update public.applicant_profiles set secondary_employment_type = 'full_time' where applicant_id = $1",
          [id],
        );
        expect((await expectParity(id, await pinnedTodays()))[0]).toBe(true);
      });

      test("a historical full_time type without a name is incomplete in both", async () => {
        const id = await newApplicant();
        expectRpcSuccess(await saveValidEmploymentV2(testClient, id, { hasSecondaryEmployment: false }));
        await sql(
          "update public.applicant_profiles set has_secondary_employment = true, secondary_employment_type = 'full_time' where applicant_id = $1",
          [id],
        );
        expect((await expectParity(id, await pinnedTodays()))[0]).toBe(false);
      });
    });

    // T6: the third concept. The database submission-readiness helper
    // internal_employment_submission_ready_today must equal the T2
    // TypeScript revisit decision, negated, for the same stored row and the
    // same pinned Berlin "today". Window dates come from the TypeScript and
    // SQL helpers themselves (both are separately pinned by their own
    // vectors), not re-derived here.
    describe("T6 submission readiness vs !employmentNeedsRevisitToday", () => {
      async function expectReadyParity(applicantId: string, pinnedTodays: string[]): Promise<boolean[]> {
        const draft = await loadEmploymentDraft(applicantId);
        expect(draft).not.toBeNull();
        const results: boolean[] = [];
        for (const pinned of pinnedTodays) {
          const rows = await sql<{ ok: boolean }>(
            "select public.internal_employment_submission_ready_today($1, $2::date) as ok",
            [applicantId, pinned],
          );
          expect({ pinned, ts: !employmentNeedsRevisitToday(draft!, pinned) }).toEqual({
            pinned,
            ts: rows[0].ok,
          });
          results.push(rows[0].ok);
        }
        return results;
      }

      test("incomplete rows (fresh, legacy-complete) are never ready", async () => {
        const fresh = await newApplicant();
        expect(await expectReadyParity(fresh, [today.iso])).toEqual([false]);
        const legacy = await newApplicant();
        await completeEuApplicantProfile(testClient, legacy);
        expect(await expectReadyParity(legacy, [today.iso])).toEqual([false]);
      });

      test("complete normal row; stale short-term year after New Year", async () => {
        const id = await newApplicant();
        expectRpcSuccess(await saveValidEmploymentV2(testClient, id, {}));
        expect(await expectReadyParity(id, [today.iso, `${year}-12-31`, `${year + 1}-01-01`])).toEqual([true, true, false]);
      });

      test("Nein for the prior agency is never affected by the window", async () => {
        const id = await newApplicant();
        expectRpcSuccess(await saveValidEmploymentV2(testClient, id, { hadTempAgencyEmployment18m: false }));
        expect(await expectReadyParity(id, [today.iso])).toEqual([true]);
      });

      test("Ja period: inside the window, exactly on the window start, one day outside", async () => {
        const windowStart = priorAgencyWindowStart(today.iso);
        const id = await newApplicant();
        expectRpcSuccess(
          await saveValidEmploymentV2(testClient, id, {
            hadTempAgencyEmployment18m: true,
            priorAgencyEmployerName: "ZA AG",
            priorAgencyClientName: "Kunde",
            priorAgencyFrom: await shift(windowStart, -30),
            priorAgencyTo: today.iso,
          }),
        );
        expect(await expectReadyParity(id, [today.iso])).toEqual([true]);

        // `to` exactly on the window start: still inside.
        await sql("update public.applicant_profiles set prior_agency_to = $2 where applicant_id = $1", [id, windowStart]);
        expect(await expectReadyParity(id, [today.iso])).toEqual([true]);

        // One day before the window start: drifted -> not ready, though still complete.
        await sql("update public.applicant_profiles set prior_agency_to = $2 where applicant_id = $1", [
          id,
          await shift(windowStart, -1),
        ]);
        expect(await expectReadyParity(id, [today.iso])).toEqual([false]);
        const [complete] = await sql<{ ok: boolean }>("select public.internal_employment_answers_complete($1, $2::date) as ok", [id, today.iso]);
        expect(complete.ok).toBe(true);
      });
    });
  },
);
