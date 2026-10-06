import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool, PoolClient } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidAddress,
  saveValidAdditionalInfo,
  saveValidBankDetails,
  saveValidEmploymentV2,
  saveValidPersonalData,
} from "../../helpers/applicant-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

// T7: a profile-step save that started before a submission committed must
// not change the submitted profile. assert_applicant_in_progress (called
// first by every profile-step writer) takes the applicant's profile row
// lock before it reads the status, the same lock order as
// submit_applicant_onboarding (profile -> applicants), so a save that
// raced a submission waits at the helper, then sees 'submitted' (P0003).
//
// The race is made deterministic with a second connection: it runs the real
// submit_applicant_onboarding in an open transaction (holding the profile
// row lock), the save RPC is started, and the test waits until the database
// itself reports the save backend as blocked by the submitter's pid
// (pg_blocking_pids) before committing. No test relies on a sleep for
// ordering.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const SUBMIT_ARGS = "true, true, false, 'test-v1'";

type Save = (client: SupabaseClient, applicantId: string) => PromiseLike<{ error: { code?: string } | null }>;

type Writer = {
  name: string;
  save: Save;
  /** Column(s) the save changes, to show the late value in a failure. */
  probe: string;
};

const WRITERS: Writer[] = [
  {
    name: "update_personal_data",
    save: (c, id) => saveValidPersonalData(c, id, { lastName: "NachAbsenden" }),
    probe: "last_name",
  },
  {
    name: "update_address",
    save: (c, id) => saveValidAddress(c, id, { street: "Nachabsendenstrasse" }),
    probe: "street",
  },
  {
    name: "update_bank_details",
    save: (c, id) => saveValidBankDetails(c, id, { accountHolder: "Nach Absenden", iban: "DE02120300000000202051" }),
    probe: "account_holder",
  },
  {
    name: "update_additional_info",
    save: (c, id) => saveValidAdditionalInfo(c, id, { providerName: "TK Nach Absenden" }),
    probe: "provider_name",
  },
];

describe.skipIf(!hasIsolatedTestEnvironment)(
  "applicant profile-step writers vs. submission (T7)",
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

    async function newApplicant(): Promise<string> {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
      return applicantId;
    }

    const submit = (id: string) =>
      client.rpc("submit_applicant_onboarding", {
        p_applicant_id: id,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: false,
        p_privacy_notice_version: "test-v1",
      });

    /** Everything a profile-step save could write, as the submitter's own transaction sees it. */
    async function stateOf(conn: Pick<Pool | PoolClient, "query">, id: string) {
      const profile = (await conn.query("select to_jsonb(p) as row from public.applicant_profiles p where applicant_id = $1", [id])).rows[0].row;
      const applicant = (
        await conn.query(
          "select status, current_step, last_activity_at::text as last_activity_at from public.applicants where id = $1",
          [id],
        )
      ).rows[0];
      return { profile, applicant };
    }

    /** Resolves once a backend running `fn` is blocked behind `blockerPid` (database-reported, not timed). */
    async function waitUntilBlockedBehind(blockerPid: number, fn: string): Promise<void> {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const rows = await sql(
          `select pid from pg_stat_activity
           where datname = current_database()
             and $1::int = any (pg_blocking_pids(pid))
             and query ilike '%' || $2 || '%'`,
          [blockerPid, fn],
        );
        if (rows.length > 0) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`no backend running ${fn} became blocked behind pid ${blockerPid}`);
    }

    describe.each(WRITERS)("$name", ({ name, save, probe }) => {
      test("a save that started before the submission committed is refused (P0003) and changes nothing", async () => {
        const id = await newApplicant();
        const submitter = await dbPool.connect();
        try {
          await submitter.query("begin");
          const { pid } = (await submitter.query("select pg_backend_pid() as pid")).rows[0];
          await submitter.query(`select public.submit_applicant_onboarding($1, ${SUBMIT_ARGS})`, [id]);
          // What the submission is about to commit (visible to its own transaction only).
          const submitted = await stateOf(submitter, id);
          expect(submitted.applicant.status).toBe("submitted");

          const pending = Promise.resolve(save(client, id));
          await waitUntilBlockedBehind(pid, name);
          await submitter.query("commit");
          const saved = await pending;

          const after = await stateOf(dbPool, id);
          // The late value must not have been written ...
          expect(after.profile[probe], `${name} wrote ${probe} after submission`).toBe(submitted.profile[probe]);
          // ... nothing else of the profile or the applicant moved ...
          expect(after).toEqual(submitted);
          // ... and the save was refused as one for a non-in-progress applicant.
          expect(saved.error?.code).toBe("P0003");
        } finally {
          submitter.release();
        }
      });

      test("a save on an in-progress applicant still succeeds", async () => {
        const id = await newApplicant();
        expectRpcSuccess((await save(client, id)) as never);
        const [row] = await sql<{ status: string }>("select status from public.applicants where id = $1", [id]);
        expect(row.status).toBe("in_progress");
      });

      test("a later save for a submitted applicant is refused (P0003)", async () => {
        const id = await newApplicant();
        expectRpcSuccess(await submit(id));
        expectRpcError((await save(client, id)) as never, "P0003");
      });
    });

    describe("save vs. save (applicant stays in progress)", () => {
      test("different writers in parallel all complete, none deadlocks, every change lands", async () => {
        const id = await newApplicant();
        const results = await Promise.all([
          saveValidPersonalData(client, id, { lastName: "ParallelA" }),
          saveValidAddress(client, id, { street: "Parallelstrasse" }),
          saveValidBankDetails(client, id, { accountHolder: "Parallel Halter" }),
          saveValidAdditionalInfo(client, id, { providerName: "Parallel Kasse" }),
          saveValidEmploymentV2(client, id, { desiredStartDate: "2027-02-01", currentEmployerName: "Parallel GmbH" }),
        ]);
        results.forEach((r) => expectRpcSuccess(r as never));
        const [p] = await sql<Record<string, string>>(
          "select last_name, street, account_holder, provider_name, current_employer_name from public.applicant_profiles where applicant_id = $1",
          [id],
        );
        expect(p).toEqual({
          last_name: "ParallelA",
          street: "Parallelstrasse",
          account_holder: "Parallel Halter",
          provider_name: "Parallel Kasse",
          current_employer_name: "Parallel GmbH",
        });
      });

      test("the same writer twice in parallel serializes: both succeed, the final row is one of the two", async () => {
        const id = await newApplicant();
        const [a, b] = await Promise.all([
          saveValidPersonalData(client, id, { lastName: "Erste" }),
          saveValidPersonalData(client, id, { lastName: "Zweite" }),
        ]);
        expectRpcSuccess(a as never);
        expectRpcSuccess(b as never);
        const [p] = await sql<{ last_name: string }>("select last_name from public.applicant_profiles where applicant_id = $1", [id]);
        expect(["Erste", "Zweite"]).toContain(p.last_name);
      });
    });

    describe("bounded concurrency smoke (no lock-order cycle)", () => {
      // Timing-independent by construction: every outcome that is legal
      // under any interleaving is accepted (success, or P0003 once the
      // submission won). It fails only on a deadlock (40P01) or any other
      // unexpected error, so it cannot flake on scheduling.
      test("several writers racing one another and a submission never deadlock", async () => {
        const ROUNDS = 4;
        for (let round = 0; round < ROUNDS; round++) {
          const id = await newApplicant();
          const saves = [
            ...WRITERS.map((w) => w.save),
            (c: SupabaseClient, applicantId: string) =>
              saveValidEmploymentV2(c, applicantId, { desiredStartDate: "2027-03-01", currentEmployerName: `Smoke ${round}` }),
            (c: SupabaseClient, applicantId: string) =>
              c.rpc("update_employment_current_status", { p_applicant_id: applicantId, p_current_status: "employed" }),
            ...WRITERS.map((w) => w.save),
          ];
          const settled = await Promise.all([
            ...saves.map((s) => Promise.resolve(s(client, id))),
            submit(id),
            ...saves.map((s) => Promise.resolve(s(client, id))),
          ]);
          const codes = settled.map((r) => r.error?.code ?? null);
          for (const code of codes) {
            expect([null, "P0003", "P0008"], `unexpected outcome ${code}`).toContain(code);
          }
          // Whether the submission won depends on interleaving (P0008 is a
          // legal refusal when a racing employment save left it incomplete
          // at that instant); a retry on a quiescent applicant must work.
          const [row] = await sql<{ status: string }>("select status from public.applicants where id = $1", [id]);
          if (row.status === "in_progress") {
            await saveValidEmploymentV2(client, id, { desiredStartDate: "2027-03-01", currentEmployerName: "Smoke Final" });
            expectRpcSuccess(await submit(id));
          }
          const [final] = await sql<{ status: string }>("select status from public.applicants where id = $1", [id]);
          expect(final.status).toBe("submitted");
        }
      });
    });

    describe("helper lock lifetime", () => {
      test("the profile row lock taken by the helper is held until the surrounding transaction ends", async () => {
        const id = await newApplicant();
        const holder = await dbPool.connect();
        const other = await dbPool.connect();
        try {
          await holder.query("begin");
          // The helper has RETURNED here; the lock must still be held.
          await holder.query("select public.assert_applicant_in_progress($1)", [id]);

          await expect(
            other.query("select 1 from public.applicant_profiles where applicant_id = $1 for update nowait", [id]),
          ).rejects.toMatchObject({ code: "55P03" });

          await holder.query("commit");
          // Released at commit.
          const free = await other.query(
            "select 1 from public.applicant_profiles where applicant_id = $1 for update nowait",
            [id],
          );
          expect(free.rowCount).toBe(1);
        } finally {
          holder.release();
          other.release();
        }
      });

      test("the lock is released when the surrounding transaction rolls back", async () => {
        const id = await newApplicant();
        const holder = await dbPool.connect();
        const other = await dbPool.connect();
        try {
          await holder.query("begin");
          await holder.query("select public.assert_applicant_in_progress($1)", [id]);
          await holder.query("rollback");
          const free = await other.query(
            "select 1 from public.applicant_profiles where applicant_id = $1 for update nowait",
            [id],
          );
          expect(free.rowCount).toBe(1);
        } finally {
          holder.release();
          other.release();
        }
      });

      test("the helper's lock and the employment writers' own T6 lock are re-entrant in one transaction (no self-block)", async () => {
        const id = await newApplicant();
        const conn = await dbPool.connect();
        try {
          await conn.query("begin");
          await conn.query("set local lock_timeout = '2s'");
          await conn.query("select public.assert_applicant_in_progress($1)", [id]);
          await conn.query("select public.update_employment_current_status($1, 'employed')", [id]);
          await conn.query("select public.assert_applicant_in_progress($1)", [id]);
          await conn.query("commit");
        } finally {
          conn.release();
        }
      });
    });

    describe("helper contract (unchanged semantics)", () => {
      test("unknown applicant -> P0002", async () => {
        expectRpcError(await client.rpc("assert_applicant_in_progress", { p_applicant_id: randomUUID() }), "P0002");
      });

      test("in-progress applicant -> success", async () => {
        const id = await newApplicant();
        expect((await client.rpc("assert_applicant_in_progress", { p_applicant_id: id })).error).toBeNull();
      });

      test.each(["submitted", "completed", "archived"])("%s applicant -> P0003", async (status) => {
        const id = await newApplicant();
        await sql("update public.applicants set status = $2::public.applicant_status_enum where id = $1", [id, status]);
        expectRpcError(await client.rpc("assert_applicant_in_progress", { p_applicant_id: id }), "P0003");
      });

      test("applicant without a profile row: the helper itself still passes; the writer's own P0002 is unchanged", async () => {
        const id = await newApplicant();
        await sql("delete from public.applicant_profiles where applicant_id = $1", [id]);
        expect((await client.rpc("assert_applicant_in_progress", { p_applicant_id: id })).error).toBeNull();
        expectRpcError((await saveValidAddress(client, id)) as never, "P0002");
      });

      test("catalog: SECURITY DEFINER, empty search_path, EXECUTE only for the owner and service_role", async () => {
        const [row] = await sql<{ secdef: boolean; config: string[]; volatility: string; acl: string[] }>(
          `select p.prosecdef as secdef, p.proconfig as config, p.provolatile::text as volatility,
                  array(select a::text from unnest(p.proacl) a order by 1) as acl
           from pg_proc p where p.oid = 'public.assert_applicant_in_progress(uuid)'::regprocedure`,
        );
        expect(row.secdef).toBe(true);
        expect(row.config).toEqual(['search_path=""']);
        expect(row.volatility).toBe("v");
        expect(row.acl).toEqual(["postgres=X/postgres", "service_role=X/postgres"]);
      });
    });
  },
);
