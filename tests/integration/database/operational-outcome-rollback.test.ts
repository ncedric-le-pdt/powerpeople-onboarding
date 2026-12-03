import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Pool } from "pg";
import { createTestDatabasePool } from "../../helpers/database";

// docs/manual-resolution/rollback.sql: applied inside one rolled-back transaction it removes what the two migrations added and
// restores the previous function bodies, owners and ACLs; re-applying the migrations afterwards gives exactly the applied state again.
// It refuses (changing nothing) when rolling back would lose data. Nothing here is committed.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const read = (p: string) => readFileSync(p, "utf8");
const M1 = read("supabase/migrations/20261206095000_belehrung_transfer_error_resolution.sql");
const M2 = read("supabase/migrations/20261206100000_operational_outcome_lifecycle.sql");
const ROLLBACK = read("docs/manual-resolution/rollback.sql");

const REPLACED = [
  "internal_archive_applicant", "internal_run_applicant_auto_archive", "internal_archive_scope", "office_list_archived_applicants",
  "office_list_applicants", "internal_belehrung_dashboard_summary", "internal_belehrung_dashboard_list", "office_list_belehrung_osh_exports",
];
const NEW = [
  "internal_belehrung_transfer_errors", "office_resolve_belehrung_transfer_error", "office_list_belehrung_transfer_resolutions",
  "guard_belehrung_transfer_resolution_immutable", "internal_applicant_closure_at", "internal_applicant_effective_outcome",
  "internal_applicant_outcome_clock", "internal_applicant_lohn_state", "internal_applicants_due_for_outcome_archive",
];

describe.skipIf(!hasIsolatedTestEnvironment)("rollback of the outcome lifecycle and transfer-error resolution migrations", () => {
  let pool: Pool;
  beforeAll(() => {
    pool = createTestDatabasePool();
  });
  afterAll(async () => {
    await pool.end();
  });

  const fingerprint = (c: { query: (s: string) => Promise<{ rows: unknown[] }> }) =>
    c.query(`select p.oid::regprocedure::text as sig, md5(pg_get_functiondef(p.oid)) as def, pg_get_userbyid(p.proowner) as owner, coalesce(p.proacl::text, '-') as acl
               from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any(array[${[...REPLACED, ...NEW].map((n) => `'${n}'`).join(",")}])
              order by 1`);
  const constraints = (c: { query: (s: string) => Promise<{ rows: unknown[] }> }) =>
    c.query(`select conrelid::regclass::text as rel, conname, pg_get_constraintdef(oid) as def from pg_constraint
              where conname in ('belehrung_osh_exports_status_check','belehrung_completion_exports_status_check','belehrung_completion_exports_block_reason_consistency','applicant_archives_source_check') order by 1, 2`);

  test("rollback removes the new objects and restores the previous bodies; re-applying the migrations reproduces the applied state", async () => {
    const c = await pool.connect();
    try {
      await c.query("begin");
      const applied = (await fingerprint(c)).rows;
      const appliedConstraints = (await constraints(c)).rows;
      expect(applied).toHaveLength(REPLACED.length + NEW.length);

      await c.query(ROLLBACK);
      const rolledBack = (await fingerprint(c)).rows as { sig: string; def: string }[];
      expect(rolledBack.map((r) => r.sig.split("(")[0].replace("public.", "")).sort()).toEqual([...REPLACED].sort());
      const before = new Map((applied as { sig: string; def: string }[]).map((r) => [r.sig, r.def]));
      // every restored function really is the previous definition, not the new one
      for (const r of rolledBack) expect(r.def, r.sig).not.toBe(before.get(r.sig));
      expect((await c.query("select to_regclass('public.belehrung_transfer_resolutions') as t")).rows[0]).toEqual({ t: null });
      expect((await constraints(c)).rows).not.toEqual(appliedConstraints);

      await c.query(M1);
      await c.query(M2);
      expect((await fingerprint(c)).rows).toEqual(applied);
      expect((await constraints(c)).rows).toEqual(appliedConstraints);

      // and the rollback can follow again
      await c.query(ROLLBACK);
      expect((await fingerprint(c)).rows).toHaveLength(REPLACED.length);
    } finally {
      await c.query("rollback");
      c.release();
    }
  });

  test("the rollback refuses, changing nothing, when it would lose or invalidate data", async () => {
    const c = await pool.connect();
    try {
      await c.query("begin");
      await c.query("savepoint s");
      // an applicant archived by the outcome rule
      const applicant = (await c.query("insert into public.applicants (email, resume_token_hash) values ($1, $2) returning id", [`rb-${Date.now()}@example.invalid`, "f".repeat(64)])).rows[0].id as string;
      await c.query("insert into public.applicant_archives (applicant_id, source) values ($1, 'auto_outcome')", [applicant]);
      await expect(c.query(ROLLBACK)).rejects.toMatchObject({ code: "P0001", message: expect.stringContaining("auto_outcome") });
      await c.query("rollback to savepoint s");
      expect((await fingerprint(c)).rows).toHaveLength(REPLACED.length + NEW.length);
    } finally {
      await c.query("rollback");
      c.release();
    }
  });
});
