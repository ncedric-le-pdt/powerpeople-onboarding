import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const ROOT = join(__dirname, "../../..");
const DOC_DIR = join(ROOT, "docs/task3-rollout");
const read = (name: string) => readFileSync(join(DOC_DIR, name), "utf-8");
const code = (sql: string) => sql.replace(/^--.*$/gm, "");

describe("TASK3 rollout files", () => {
  const rollback = read("rollback-task3.sql");
  const preflight = read("preflight.sql");
  const inventory = read("inventory.sql");
  const backupVerify = read("backup-verify.sql");
  const dueAnalysis = read("archive-due-analysis.sql");
  const readme = read("README.md");

  test("the rollback script is manual only: outside migrations, psql-only and confirmation-gated", () => {
    expect(existsSync(join(ROOT, "supabase/migrations/rollback-task3.sql"))).toBe(false);
    for (const dir of ["supabase/migrations", "supabase"]) {
      expect(readdirSync(join(ROOT, dir)).filter((n) => /rollback|preflight/i.test(n))).toEqual([]);
    }
    expect(rollback).toContain("\\if :{?confirm_task3_rollback}");
    expect(rollback).toContain("\\quit");
    expect(rollback).toMatch(/auto_archive_enabled/);
    expect(readme).toContain("-v confirm_task3_rollback=1");
  });

  test("the rollback never drops or truncates a table and never writes to a TASK3 table (it only reads the job setting)", () => {
    // The restored function bodies legitimately contain DML; what matters is that the script itself
    // drops no table, truncates nothing and never references the TASK3 tables.
    const sql = code(rollback);
    expect(sql).not.toMatch(/drop\s+table|truncate\s/i);
    expect(sql).not.toMatch(/applicant_(operational_outcomes|operational_events|archives|archive_events|lifecycle_job_runs)\b/);
  });

  test("the preflight and inventory are read-only", () => {
    for (const sql of [code(preflight), code(inventory), code(backupVerify), code(dueAnalysis)]) {
      expect(sql).not.toMatch(/\b(insert\s+into|delete\s+from|truncate|create\s+(or\s+replace\s+)?(table|function|index|trigger|temp)|alter\s+table|drop\s+(table|function|trigger))\b/i);
    }
    expect(inventory).toContain("default_transaction_read_only = on");
    expect(backupVerify).toContain("default_transaction_read_only = on");
    expect(dueAnalysis).toContain("default_transaction_read_only = on");
    expect(preflight).toContain("raise exception");
    expect(preflight).toContain("PREFLIGHT OK");
  });

  test("the files contain no credentials, hosts or personal data, and the docs state the scratch-only test", () => {
    const docs = ["backup-and-restore-check.md", "compatibility-rehearsal.md", "archive-first-run.md"].map(read);
    for (const text of [rollback, preflight, inventory, backupVerify, dueAnalysis, readme, ...docs]) {
      expect(text).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
      expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}|sb_secret|sb_publishable|BEGIN [A-Z ]*PRIVATE KEY|postgres(ql)?:\/\//i);
      expect(text).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/);
    }
    expect(readme).toContain("tested on a scratch database, never on production");
    expect(readme).toContain("Rollback decision tree");
    expect(read("archive-first-run.md")).toContain("Evaluate-only procedure");
    expect(read("backup-and-restore-check.md")).toContain("throw-away container");
    expect(readme).toContain("Do not apply any migration unless it prints `PREFLIGHT OK`");
  });
});
