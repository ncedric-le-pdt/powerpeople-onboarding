import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const ROOT = join(__dirname, "../../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf-8");

describe("partial_success follow-up migration and rollout scripts", () => {
  const migration = "20261120130000_partial_success_export_handling.sql";

  test("the migration sorts after the four TASK3 migrations and every Belehrungen migration", () => {
    const names = readdirSync(join(ROOT, "supabase/migrations")).sort();
    const idx = names.indexOf(migration);
    expect(idx).toBeGreaterThan(-1);
    for (const earlier of [
      "20261120090000_applicant_operational_outcomes.sql",
      "20261120100000_dashboard_latest_exports.sql",
      "20261120110000_applicant_archive_restore.sql",
      "20261120120000_applicant_auto_archive.sql",
    ]) {
      expect(names.indexOf(earlier)).toBeGreaterThan(-1);
      expect(names.indexOf(earlier)).toBeLessThan(idx);
    }
    // pending Belehrungen migrations are at most 20261119400000
    expect(migration > "20261119400000").toBe(true);
  });

  test("the migration only adds a helper and replaces TASK3 functions: no table change, no data change", () => {
    const sql = read(`supabase/migrations/${migration}`).replace(/^--.*$/gm, "");
    expect(sql).not.toMatch(/\b(create|alter|drop)\s+table\b|\binsert\s+into\s+public\.applicant_zvoove_export_attempts\b|\bupdate\s+public\.applicant_zvoove_export_attempts\b|\bdelete\s+from\b/i);
    expect(sql).toContain("revoke all on function public.internal_applicant_has_unresolved_partial_export(uuid)");
  });

  test("the preflight knows the new function and the rollback removes it", () => {
    expect(read("docs/task3-rollout/preflight.sql")).toContain("internal_applicant_has_unresolved_partial_export");
    expect(read("docs/task3-rollout/rollback-task3.sql")).toContain(
      "drop function if exists public.internal_applicant_has_unresolved_partial_export(uuid);",
    );
  });
});
