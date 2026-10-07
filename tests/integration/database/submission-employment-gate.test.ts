import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidEmploymentV2,
  type EmploymentV2Overrides,
} from "../../helpers/applicant-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

// T6: submit_applicant_onboarding is the authority for the employment
// answers on the in_progress -> submitted transition (P0008, hints
// employment_incomplete | employment_revisit). Every date below is derived
// from the database's own Berlin "today" (never a literal year or the
// wall-clock midnight), because the RPC deliberately has no clock hook.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const VALID_DECLARATIONS = {
  p_information_correct: true,
  p_privacy_notice_acknowledged: true,
  p_document_authenticity_confirmed: false,
  p_privacy_notice_version: "test-v1",
};

describe.skipIf(!hasIsolatedTestEnvironment)(
  "submit_applicant_onboarding: employment gate (T6)",
  { timeout: 120_000 },
  () => {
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

    /** Berlin today, window start and year, all from the database. */
    async function dbDates() {
      const [r] = await sql<{ today: string; window_start: string; year: number }>(
        `select public.internal_berlin_today()::text as today,
                public.internal_prior_agency_window_start(public.internal_berlin_today())::text as window_start,
                extract(year from public.internal_berlin_today())::int as year`,
      );
      return { today: r.today, windowStart: r.window_start, year: r.year };
    }

    async function shift(dateIso: string, days: number): Promise<string> {
      return (await sql<{ d: string }>("select ($1::date + $2::int)::text as d", [dateIso, days]))[0].d;
    }

    /** A complete in-progress applicant who answered the T2 questionnaire. */
    async function newApplicant(overrides?: EmploymentV2Overrides): Promise<string> {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
      if (overrides) {
        expectRpcSuccess(
          await saveValidEmploymentV2(client, applicantId, { desiredStartDate: "2027-01-01", ...overrides }),
        );
      }
      return applicantId;
    }

    const submit = (applicantId: string) =>
      client.rpc("submit_applicant_onboarding", { p_applicant_id: applicantId, ...VALID_DECLARATIONS });

    async function expectSubmitted(applicantId: string) {
      expectRpcSuccess(await submit(applicantId));
      const [row] = await sql<{ status: string }>("select status from public.applicants where id = $1", [applicantId]);
      expect(row.status).toBe("submitted");
    }

    async function expectRefused(applicantId: string, hint: "employment_incomplete" | "employment_revisit") {
      const result = await submit(applicantId);
      const error = expectRpcError(result, "P0008");
      expect(error.hint).toBe(hint);
      // Nothing was written: still in progress, no workflow row/event.
      const [row] = await sql<{ status: string; submitted_at: string | null }>(
        "select status, submitted_at from public.applicants where id = $1",
        [applicantId],
      );
      expect(row).toEqual({ status: "in_progress", submitted_at: null });
      const [wf] = await sql<{ n: string }>(
        "select count(*)::text as n from public.applicant_workflow_events where applicant_id = $1",
        [applicantId],
      );
      expect(wf.n).toBe("0");
    }

    describe("current status", () => {
      test("valid Hauptbeschäftigung submits", async () => {
        await expectSubmitted(await newApplicant());
      });

      test("employed without employer -> employment_incomplete", async () => {
        const id = await newApplicant();
        await sql("update public.applicant_profiles set current_employer_name = null where applicant_id = $1", [id]);
        await expectRefused(id, "employment_incomplete");
      });

      test("employed without Vollzeit/Teilzeit -> employment_incomplete", async () => {
        const id = await newApplicant();
        await sql("update public.applicant_profiles set current_employment_type = null where applicant_id = $1", [id]);
        await expectRefused(id, "employment_incomplete");
      });

      test("valid Werkstudent submits without an employment type", async () => {
        const id = await newApplicant({ currentStatus: "working_student", currentEmployerName: "Werk GmbH", currentEmploymentType: null });
        const [row] = await sql<{ t: string | null }>(
          "select current_employment_type::text as t from public.applicant_profiles where applicant_id = $1",
          [id],
        );
        expect(row.t).toBeNull();
        await expectSubmitted(id);
      });

      test("Werkstudent without employer -> employment_incomplete", async () => {
        const id = await newApplicant({ currentStatus: "working_student", currentEmployerName: "Werk GmbH" });
        await sql("update public.applicant_profiles set current_employer_name = null where applicant_id = $1", [id]);
        await expectRefused(id, "employment_incomplete");
      });

      test("valid apprentice submits; apprentice without company -> employment_incomplete", async () => {
        const ok = await newApplicant({ currentStatus: "apprentice", apprenticeshipCompanyName: "Azubi AG", currentEmployerName: null, currentEmploymentType: null });
        await expectSubmitted(ok);

        const bad = await newApplicant({ currentStatus: "apprentice", apprenticeshipCompanyName: "Azubi AG", currentEmployerName: null, currentEmploymentType: null });
        await sql("update public.applicant_profiles set apprenticeship_company_name = null where applicant_id = $1", [bad]);
        await expectRefused(bad, "employment_incomplete");
      });

      test("valid 'other' submits; 'other' without text stays rejected by the existing P0004 profile check", async () => {
        const ok = await newApplicant({ currentStatus: "other", otherCurrentStatus: "Praktikum", currentEmployerName: null, currentEmploymentType: null });
        await expectSubmitted(ok);

        const bad = await newApplicant({ currentStatus: "other", otherCurrentStatus: "Praktikum", currentEmployerName: null, currentEmploymentType: null });
        await sql("update public.applicant_profiles set other_current_status = null where applicant_id = $1", [bad]);
        expectRpcError(await submit(bad), "P0004");
      });

      test.each(["university_student", "school_student", "job_seeking"])(
        "%s submits with the cross-cutting answers only",
        async (status) => {
          const id = await newApplicant({ currentStatus: status, currentEmployerName: null, currentEmploymentType: null });
          await expectSubmitted(id);
        },
      );
    });

    describe("secondary employment", () => {
      test("NULL parent answer blocks", async () => {
        const id = await newApplicant();
        await sql("update public.applicant_profiles set has_secondary_employment = null where applicant_id = $1", [id]);
        await expectRefused(id, "employment_incomplete");
      });

      test("false parent answer passes without child details", async () => {
        await expectSubmitted(await newApplicant({ hasSecondaryEmployment: false }));
      });

      test("true without a type blocks", async () => {
        const id = await newApplicant({ hasSecondaryEmployment: true, secondaryEmploymentType: "short_term" });
        // The employer name may only exist alongside a type (CHECK), so both go.
        await sql(
          "update public.applicant_profiles set secondary_employment_type = null, secondary_employer_name = null where applicant_id = $1",
          [id],
        );
        await expectRefused(id, "employment_incomplete");
      });

      test("type 'other' without text blocks", async () => {
        const id = await newApplicant({
          hasSecondaryEmployment: true,
          secondaryEmploymentType: "other",
          secondaryEmploymentOther: "Etwas",
        });
        await sql("update public.applicant_profiles set secondary_employment_other = null where applicant_id = $1", [id]);
        await expectRefused(id, "employment_incomplete");
      });

      test("a short_term Nebenbeschäftigung does NOT answer the annual short-term question", async () => {
        const id = await newApplicant({ hasSecondaryEmployment: true, secondaryEmploymentType: "short_term" });
        await sql(
          `update public.applicant_profiles
              set had_short_term_employment_this_year = null, short_term_employment_year = null, short_term_employment_days = null
            where applicant_id = $1`,
          [id],
        );
        await expectRefused(id, "employment_incomplete");
      });
    });

    describe("prior Personaldienstleister", () => {
      test("NULL parent answer blocks", async () => {
        const id = await newApplicant();
        await sql("update public.applicant_profiles set had_temp_agency_employment_18m = null where applicant_id = $1", [id]);
        await expectRefused(id, "employment_incomplete");
      });

      test("Nein passes without details", async () => {
        await expectSubmitted(await newApplicant({ hadTempAgencyEmployment18m: false }));
      });

      test("Ja with a valid overlapping period passes", async () => {
        const { today } = await dbDates();
        const id = await newApplicant({
          hadTempAgencyEmployment18m: true,
          priorAgencyEmployerName: "ZA AG",
          priorAgencyClientName: "Kunde",
          priorAgencyFrom: await shift(today, -40),
          priorAgencyTo: today,
        });
        await expectSubmitted(id);
      });

      test("Ja with missing details is impossible to persist (CHECK) so can never reach submission", async () => {
        const { today } = await dbDates();
        const id = await newApplicant({
          hadTempAgencyEmployment18m: true,
          priorAgencyEmployerName: "ZA AG",
          priorAgencyClientName: "Kunde",
          priorAgencyFrom: await shift(today, -40),
          priorAgencyTo: today,
        });
        await expect(
          sql("update public.applicant_profiles set prior_agency_client_name = null where applicant_id = $1", [id]),
        ).rejects.toThrow(/applicant_profiles_prior_agency_consistent/);
        await expect(
          sql("update public.applicant_profiles set prior_agency_from = $2 where applicant_id = $1", [id, await shift(today, 1)]),
        ).rejects.toThrow(/applicant_profiles_prior_agency_period_order/);
      });

      test("a period ending in the future blocks", async () => {
        const { today } = await dbDates();
        const id = await newApplicant({
          hadTempAgencyEmployment18m: true,
          priorAgencyEmployerName: "ZA AG",
          priorAgencyClientName: "Kunde",
          priorAgencyFrom: await shift(today, -40),
          priorAgencyTo: today,
        });
        await sql("update public.applicant_profiles set prior_agency_to = $2 where applicant_id = $1", [id, await shift(today, 1)]);
        await expectRefused(id, "employment_incomplete");
      });

      test("a period ending exactly on the window start passes; one day earlier -> employment_revisit", async () => {
        const { windowStart } = await dbDates();
        const edge = await newApplicant({
          hadTempAgencyEmployment18m: true,
          priorAgencyEmployerName: "ZA AG",
          priorAgencyClientName: "Kunde",
          priorAgencyFrom: await shift(windowStart, -30),
          priorAgencyTo: windowStart,
        });
        await expectSubmitted(edge);

        // Valid when saved (overlapping), then it drifts: modelled by moving
        // the stored period out of today's window directly.
        const drifted = await newApplicant({
          hadTempAgencyEmployment18m: true,
          priorAgencyEmployerName: "ZA AG",
          priorAgencyClientName: "Kunde",
          priorAgencyFrom: await shift(windowStart, -30),
          priorAgencyTo: windowStart,
        });
        await sql("update public.applicant_profiles set prior_agency_to = $2 where applicant_id = $1", [
          drifted,
          await shift(windowStart, -1),
        ]);
        await expectRefused(drifted, "employment_revisit");

        // Preserved exactly as saved: no silent Nein, no cleared details.
        const [row] = await sql<{ yes: boolean; to: string; employer: string }>(
          `select had_temp_agency_employment_18m as yes, prior_agency_to::text as "to", prior_agency_employer_name as employer
             from public.applicant_profiles where applicant_id = $1`,
          [drifted],
        );
        expect(row).toEqual({ yes: true, to: await shift(windowStart, -1), employer: "ZA AG" });
      });

      test("the drifted applicant resolves it by a new overlapping period or an explicit Nein", async () => {
        const { today, windowStart } = await dbDates();
        const mk = async () => {
          const id = await newApplicant({
            hadTempAgencyEmployment18m: true,
            priorAgencyEmployerName: "ZA AG",
            priorAgencyClientName: "Kunde",
            priorAgencyFrom: await shift(windowStart, -30),
            priorAgencyTo: windowStart,
          });
          await sql("update public.applicant_profiles set prior_agency_to = $2 where applicant_id = $1", [
            id,
            await shift(windowStart, -1),
          ]);
          return id;
        };

        const viaNewPeriod = await mk();
        await expectRefused(viaNewPeriod, "employment_revisit");
        expectRpcSuccess(
          await saveValidEmploymentV2(client, viaNewPeriod, {
            desiredStartDate: "2027-01-01",
            hadTempAgencyEmployment18m: true,
            priorAgencyEmployerName: "ZA AG",
            priorAgencyClientName: "Kunde",
            priorAgencyFrom: await shift(today, -10),
            priorAgencyTo: today,
          }),
        );
        await expectSubmitted(viaNewPeriod);

        const viaNein = await mk();
        expectRpcSuccess(
          await saveValidEmploymentV2(client, viaNein, { desiredStartDate: "2027-01-01", hadTempAgencyEmployment18m: false }),
        );
        await expectSubmitted(viaNein);
      });
    });

    describe("annual short-term employment", () => {
      test("unanswered blocks", async () => {
        const id = await newApplicant();
        await sql(
          `update public.applicant_profiles
              set had_short_term_employment_this_year = null, short_term_employment_year = null, short_term_employment_days = null
            where applicant_id = $1`,
          [id],
        );
        await expectRefused(id, "employment_incomplete");
      });

      test("Nein for the current year passes", async () => {
        await expectSubmitted(await newApplicant({ hadShortTermEmploymentThisYear: false }));
      });

      test("Ja for the current year with valid days passes", async () => {
        await expectSubmitted(await newApplicant({ hadShortTermEmploymentThisYear: true, shortTermEmploymentDays: 30 }));
      });

      test("Ja without days is impossible to persist (CHECK) so can never reach submission", async () => {
        const id = await newApplicant({ hadShortTermEmploymentThisYear: true, shortTermEmploymentDays: 30 });
        await expect(
          sql("update public.applicant_profiles set short_term_employment_days = null where applicant_id = $1", [id]),
        ).rejects.toThrow(/applicant_profiles_short_term/);
        await expect(
          sql("update public.applicant_profiles set short_term_employment_days = 367 where applicant_id = $1", [id]),
        ).rejects.toThrow(/applicant_profiles_short_term/);
      });

      test.each([true, false])(
        "an answer (%s) for the previous Berlin year blocks (Dec -> Jan) and is not carried over",
        async (answer) => {
          const { year } = await dbDates();
          const id = await newApplicant(
            answer ? { hadShortTermEmploymentThisYear: true, shortTermEmploymentDays: 30 } : { hadShortTermEmploymentThisYear: false },
          );
          await sql("update public.applicant_profiles set short_term_employment_year = $2 where applicant_id = $1", [id, year - 1]);
          await expectRefused(id, "employment_incomplete");

          // Untouched: not silently re-dated to the new year.
          const [row] = await sql<{ y: number; b: boolean }>(
            "select short_term_employment_year as y, had_short_term_employment_this_year as b from public.applicant_profiles where applicant_id = $1",
            [id],
          );
          expect(row).toEqual({ y: year - 1, b: answer });
        },
      );
    });

    describe("historical applicants are never evaluated", () => {
      async function historical(status: "submitted" | "completed" | "archived"): Promise<string> {
        // A pre-T2 applicant exactly as the OLD submission RPC left them:
        // legacy employment (every T2 column NULL) and the status the old
        // RPC/Office flow produced. Direct DB setup is legitimate because
        // the gated RPC can no longer create this state.
        const { applicantId } = await createSyntheticApplicant(client);
        tracker.track(applicantId);
        await completeEuApplicantProfile(client, applicantId);
        await sql(
          `update public.applicants
              set status = $2::public.applicant_status_enum,
                  submitted_at = now(),
                  completed_at = case when $2 = 'completed' then now() else null end
            where id = $1`,
          [applicantId, status],
        );
        return applicantId;
      }

      async function snapshot(applicantId: string) {
        return sql(
          `select a.status::text, a.submitted_at, a.completed_at, a.current_step, a.last_activity_at,
                  to_jsonb(p) as profile
             from public.applicants a join public.applicant_profiles p on p.applicant_id = a.id
            where a.id = $1`,
          [applicantId],
        );
      }

      test("a submitted pre-T2 applicant: replay is idempotent, never P0008, nothing changes", async () => {
        const id = await historical("submitted");
        const before = await snapshot(id);
        expect(before[0]).toMatchObject({ status: "submitted" });
        expectRpcSuccess(await submit(id));
        expectRpcSuccess(await submit(id));
        expect(await snapshot(id)).toEqual(before);
        const [wf] = await sql<{ n: string }>(
          "select count(*)::text as n from public.applicant_workflow_events where applicant_id = $1",
          [id],
        );
        expect(wf.n).toBe("0");
      });

      test.each(["completed", "archived"] as const)("%s keeps the existing P0003, not P0008", async (status) => {
        const id = await historical(status);
        const before = await snapshot(id);
        expectRpcError(await submit(id), "P0003");
        expect(await snapshot(id)).toEqual(before);
      });

      test("the migration itself only creates/replaces functions: no data, schema or status statements", () => {
        const text = readFileSync(
          resolve(process.cwd(), "supabase/migrations/20261019090000_submit_employment_gate.sql"),
          "utf8",
        )
          .split("\n")
          .filter((line) => !line.trim().startsWith("--"))
          .join("\n")
          .toLowerCase();
        expect(text).not.toMatch(/\balter\s+table\b/);
        expect(text).not.toMatch(/\bdrop\s+(table|column|function)\b/);
        expect(text).not.toMatch(/\binsert\s+into\s+public\.applicants\b/);
        expect(text).not.toMatch(/\bdelete\s+from\b/);
        // The only `update` statements are the existing writes inside the
        // replaced function bodies (submission, employment saves); none is a
        // top-level data statement and none touches another table.
        const updates = new Set([...text.matchAll(/\bupdate\s+public\.(\w+)/g)].map((m) => m[1]));
        expect([...updates].sort()).toEqual(["applicant_profiles", "applicants"]);
      });
    });

    describe("lock / concurrency", () => {
      test("a concurrent employment save blocks the submission, which then evaluates the committed row", async () => {
        const id = await newApplicant();
        const saver = await dbPool.connect();
        try {
          await saver.query("begin");
          // Takes the profile row lock, exactly like update_employment_v2's UPDATE.
          await saver.query("update public.applicant_profiles set current_employer_name = null where applicant_id = $1", [id]);

          let settled = false;
          const pending = submit(id).then((r) => {
            settled = true;
            return r;
          });
          await new Promise((r) => setTimeout(r, 750));
          expect(settled).toBe(false); // waiting on the lock, not racing past it

          await saver.query("commit");
          const result = await pending;
          // Evaluated against the committed (now incomplete) row, never the stale one.
          expect(expectRpcError(result, "P0008").hint).toBe("employment_incomplete");
        } finally {
          saver.release();
        }
        const [row] = await sql<{ status: string }>("select status from public.applicants where id = $1", [id]);
        expect(row.status).toBe("in_progress");
      });

      // The save below starts (and passes its in-progress check) while the
      // submission transaction is still open, i.e. the exact interleaving
      // "S asserts in_progress, T locks+gates, S waits on the row, T commits".
      // The submitted state must then still be the row that passed the gate.
      const saveVsSubmit: [string, (id: string) => PromiseLike<{ error: { code?: string } | null }>][] = [
        [
          "update_employment_v2",
          (id) => saveValidEmploymentV2(client, id, { desiredStartDate: "2027-01-01", currentEmployerName: "Nach Absenden GmbH" }),
        ],
        [
          "update_employment",
          (id) =>
            client.rpc("update_employment", {
              p_applicant_id: id,
              p_current_status: "apprentice",
              p_other_current_status: null,
              p_desired_start_date: "2027-01-01",
              p_has_secondary_employment: false,
              p_secondary_employment_type: null,
              p_secondary_employment_other: null,
              p_apprenticeship_company_name: "Nach Absenden GmbH",
            }),
        ],
        [
          "update_employment_current_status",
          (id) => client.rpc("update_employment_current_status", { p_applicant_id: id, p_current_status: "apprentice" }),
        ],
      ];

      test.each(saveVsSubmit)(
        "an %s that started before the submission committed cannot change the submitted employment data",
        async (_name, save) => {
          const id = await newApplicant();
          const before = await sql(
            "select current_status::text, current_employer_name, current_employment_type::text, apprenticeship_company_name from public.applicant_profiles where applicant_id = $1",
            [id],
          );
          const submitter = await dbPool.connect();
          try {
            await submitter.query("begin");
            await submitter.query(
              "select public.submit_applicant_onboarding($1, true, true, false, 'test-v1')",
              [id],
            );

            let settled = false;
            const pendingSave = save(id).then((r) => {
              settled = true;
              return r;
            });
            await new Promise((r) => setTimeout(r, 750));
            expect(settled).toBe(false); // the save is waiting on the submission's lock
            await submitter.query("commit");
            const saved = await pendingSave;

            // Refused as a save for an applicant who is no longer in progress.
            expect(saved.error?.code).toBe("P0003");
          } finally {
            submitter.release();
          }
          const [row] = await sql<{ status: string }>("select status from public.applicants where id = $1", [id]);
          expect(row.status).toBe("submitted");
          expect(
            await sql(
              "select current_status::text, current_employer_name, current_employment_type::text, apprenticeship_company_name from public.applicant_profiles where applicant_id = $1",
              [id],
            ),
          ).toEqual(before);
        },
      );

      test("two concurrent submissions create exactly one workflow row and one event", async () => {
        const id = await newApplicant();
        const [a, b] = await Promise.all([submit(id), submit(id)]);
        expectRpcSuccess(a);
        expectRpcSuccess(b);
        const [events] = await sql<{ n: string }>(
          "select count(*)::text as n from public.applicant_workflow_events where applicant_id = $1",
          [id],
        );
        const [rows] = await sql<{ n: string }>(
          "select count(*)::text as n from public.applicant_office_workflow where applicant_id = $1",
          [id],
        );
        expect(events.n).toBe("1");
        expect(rows.n).toBe("1");
      });
    });

    describe("internal helper", () => {
      test("employment_submission_ready_today mirrors persisted completeness plus window drift for a pinned today", async () => {
        const { today, windowStart } = await dbDates();
        const id = await newApplicant({
          hadTempAgencyEmployment18m: true,
          priorAgencyEmployerName: "ZA AG",
          priorAgencyClientName: "Kunde",
          priorAgencyFrom: await shift(windowStart, -30),
          priorAgencyTo: windowStart,
        });
        const ready = async (pinned: string) =>
          (await sql<{ ok: boolean }>("select public.internal_employment_submission_ready_today($1, $2::date) as ok", [id, pinned]))[0].ok;
        expect(await ready(today)).toBe(true);
        expect(await ready(await shift(today, 1))).toBe(false); // window start moved past `to` (drift)
        expect(await ready(`${Number(today.slice(0, 4)) + 1}-01-02`)).toBe(false);
      });
    });
  },
);
