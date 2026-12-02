import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { expectRpcSuccess } from "../../helpers/rpc";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";

// The read-only production verification (docs/manual-resolution/phase-a-prod-verification.sql) validated against an
// isolated database: it runs statement by statement inside a read-only transaction, selects no personal data, and
// its counts match a known fixture. The fixture uses far-past dates so the result does not depend on other data:
// every figure is asserted as a DIFFERENCE from the same query run before the fixture existed.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const SQL = readFileSync("docs/manual-resolution/phase-a-prod-verification.sql", "utf8");

type Row = Record<string, unknown>;

describe.skipIf(!hasIsolatedTestEnvironment)("production verification SQL (phase A)", () => {
  let client: SupabaseClient;
  let pool: Pool;
  const ids: string[] = [];

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    pool = createTestDatabasePool();
  });
  afterEach(async () => {
    if (ids.length > 0) {
      await pool.query("delete from public.applicants where id = any($1::uuid[])", [ids]);
      ids.length = 0;
    }
  });
  afterAll(async () => {
    await pool.end();
  });

  const statements = SQL.split(/;\s*\n/)
    .map((s) => s.replace(/^\s*--.*$/gm, "").trim())
    .filter((s) => s.length > 0 && !/^set default_transaction_read_only/i.test(s));

  async function runAll(): Promise<Record<string, Row[]>> {
    const c = await pool.connect();
    const out: Record<string, Row[]> = {};
    try {
      await c.query("begin read only");
      for (const statement of statements) {
        const result = await c.query(statement);
        for (const row of result.rows) (out[String(row.section)] ??= []).push(row);
        if (result.rows.length === 0) {
          const name = /'([^']+)'\s+as section/.exec(statement)?.[1];
          if (name) out[name] ??= [];
        }
      }
      await c.query("rollback");
    } finally {
      c.release();
    }
    return out;
  }

  async function concluded(options: { kind: "outcome" | "mark"; outcome?: string; decidedAt: string; branch?: boolean; submitted?: boolean }) {
    const { applicantId } = await createSyntheticApplicant(client);
    ids.push(applicantId);
    if (options.branch !== false) expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", branch: "Berlin" }));
    await pool.query("update public.applicants set status = $2, submitted_at = $3 where id = $1", [
      applicantId, options.submitted === false ? "in_progress" : "submitted", options.submitted === false ? null : "2020-01-01T00:00:00Z",
    ]);
    if (options.kind === "outcome") {
      await pool.query("insert into public.applicant_operational_outcomes (applicant_id, outcome, decided_at) values ($1, $2, $3)", [applicantId, options.outcome, options.decidedAt]);
    } else {
      await pool.query("insert into public.applicant_onboarding_suppressions (applicant_id, suppressed_at) values ($1, $2)", [applicantId, options.decidedAt]);
    }
    return applicantId;
  }

  const sum = (rows: Row[] | undefined, key: string) => (rows ?? []).reduce((n, r) => n + Number(r[key] ?? 0), 0);

  test("every statement is a SELECT, runs read-only, and returns no personal data columns", async () => {
    expect(statements.length).toBeGreaterThanOrEqual(10);
    for (const s of statements) {
      expect(s).toMatch(/^(select|with)\b/i);
      expect(s).not.toMatch(/\b(insert|update|delete|truncate|drop|alter|create|grant)\b\s/i);
      expect(s).not.toMatch(/first_name|last_name|\bemail\b|personalnummer|\breason\b|iban|phone/i);
    }
    const result = await runAll();
    expect(Object.keys(result)).toEqual(expect.arrayContaining(["1 settings", "2 concluded by storage", "3 non-archived concluded", "4 eligible now by stage", "6 legacy status archived without archive row"]));
    // a write inside the read-only transaction is refused
    const c = await pool.connect();
    try {
      await c.query("begin read only");
      await expect(c.query("insert into public.applicant_lifecycle_settings (key, value) values ('x', 'y')")).rejects.toMatchObject({ code: "25006" });
    } finally {
      await c.query("rollback").catch(() => undefined);
      c.release();
    }
  });

  test("counts both storage mechanisms and classifies eligibility and the stage the applicants would reach", async () => {
    const before = await runAll();
    const longAgo = "2020-06-01T00:00:00Z"; // decided years ago: eligible now, and already past the 35-day boundary
    const recent = new Date(Date.now() - 2 * 86400_000).toISOString(); // decided 2 days ago: still holding
    await concluded({ kind: "outcome", outcome: "nicht_angetreten", decidedAt: longAgo });
    await concluded({ kind: "outcome", outcome: "manuell_erledigt", decidedAt: longAgo });
    await concluded({ kind: "outcome", outcome: "nicht_angetreten", decidedAt: recent });
    await concluded({ kind: "mark", decidedAt: longAgo, submitted: false });
    await concluded({ kind: "mark", decidedAt: longAgo, submitted: false, branch: false }); // pre-submission mark without branch: excluded
    const after = await runAll();

    const delta = (name: string, key: string, rep?: string) =>
      sum(after[name]?.filter((r) => !rep || r.representation === rep), key) - sum(before[name]?.filter((r) => !rep || r.representation === rep), key);

    expect(delta("2 concluded by storage", "applicants", "post_submission_outcome")).toBe(3);
    expect(delta("2 concluded by storage", "applicants", "pre_submission_mark")).toBe(2);
    expect(delta("3 non-archived concluded", "non_archived")).toBe(5);
    expect(delta("3 non-archived concluded", "no_branch_excluded")).toBe(1);
    expect(delta("3 non-archived concluded", "still_holding")).toBe(1);
    expect(delta("3 non-archived concluded", "archive_eligible_now")).toBe(3);
    expect(delta("4 eligible now by stage", "archive_eligible_now")).toBe(3);
    expect(delta("4 eligible now by stage", "would_stay_in_archiv")).toBe(0);
    expect(delta("4 eligible now by stage", "later_stage_loeschpruefung") + delta("4 eligible now by stage", "later_stage_retention")).toBe(3);

    // the preview and the real rule agree on who is eligible
    const due = await pool.query("select count(*)::int as n from public.internal_applicants_due_for_outcome_archive(now(), 5, $1::uuid[])", [ids]);
    expect(due.rows[0].n).toBe(3);
  });

  test("reports legacy status-archived applicants without an archive row separately (not repaired, not archived by the new rule)", async () => {
    const before = await runAll();
    const id = await concluded({ kind: "outcome", outcome: "nicht_angetreten", decidedAt: "2020-06-01T00:00:00Z" });
    await pool.query("update public.applicants set status = 'archived' where id = $1", [id]);
    const after = await runAll();
    expect(sum(after["6 legacy status archived without archive row"], "applicants") - sum(before["6 legacy status archived without archive row"], "applicants")).toBe(1);
    expect(sum(after["6 legacy status archived without archive row"], "of_which_concluded") - sum(before["6 legacy status archived without archive row"], "of_which_concluded")).toBe(1);
    expect(sum(after["3 non-archived concluded"], "legacy_status_archived_excluded") - sum(before["3 non-archived concluded"], "legacy_status_archived_excluded")).toBe(1);
    const due = await pool.query("select count(*)::int as n from public.internal_applicants_due_for_outcome_archive(now(), 5, $1::uuid[])", [[id]]);
    expect(due.rows[0].n).toBe(0);
    // nothing was repaired by running the preview
    expect((await pool.query("select status::text from public.applicants where id = $1", [id])).rows[0].status).toBe("archived");
  });
});
