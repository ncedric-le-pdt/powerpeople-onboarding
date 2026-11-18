import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const SCRIPT_PATH = join(__dirname, "../../../scripts/belehrungen/record-renewal-review.mjs");
const SOURCE = readFileSync(SCRIPT_PATH, "utf8");
const CODE = SOURCE.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
const MIGRATION = readFileSync(join(__dirname, "../../../supabase/migrations/20261119230000_belehrung_renewal_review_record.sql"), "utf8");
const SQL = MIGRATION.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");

describe("record-renewal-review.mjs", () => {
  test("it cannot take or set a time: no date option, no timestamp argument, no direct table write", () => {
    expect(CODE).not.toMatch(/\bat:|\bdate:|\btimestamp|new Date|Date\.now|reviewed_at:/i);
    expect(CODE).toContain("options: { execute:");
    expect(CODE).not.toMatch(/--at|--date|--time/);
    expect(CODE).not.toMatch(/\.(insert|update|upsert|delete)\(/);
    expect(CODE.match(/\.rpc\("([a-z_]+)"/g)).toEqual(['.rpc("belehrung_record_renewal_review"']);
    expect(CODE).toContain("p_interval_months: settings.renewal_interval_months");
  });

  test("without --execute it writes nothing (the RPC sits behind the dry-run exit)", () => {
    expect(CODE.indexOf("if (!values.execute)")).toBeGreaterThan(-1);
    expect(CODE.indexOf("if (!values.execute)")).toBeLessThan(CODE.indexOf('.rpc("belehrung_record_renewal_review"'));
  });

  test("it needs the server environment and stops before any request without it", () => {
    const r = spawnSync(process.execPath, [SCRIPT_PATH], { env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv, encoding: "utf8", timeout: 10_000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("SUPABASE_SECRET_KEY are required");
  });
});

describe("renewal review migration", () => {
  test("it changes no data and enables nothing", () => {
    expect(SQL).not.toMatch(/insert\s+into\s+public\.belehrung_settings\b/i);
    expect(SQL).not.toMatch(/update\s+public\.belehrung_settings\s+set\s+(automatic|live|renewal_interval_months)/i);
    expect(SQL).not.toMatch(/automatic_(invitations|renewal|reminders)_enabled\s*=\s*true|live_sending_enabled\s*=\s*true/i);
    expect(SQL).not.toMatch(/grant\s+(insert|update|delete|all)[^;]*\bto\s+(anon|authenticated|service_role)/i);
  });

  test("the function is service_role-only and its only update sets the review to now()", () => {
    expect(SQL).toContain("grant execute on function public.belehrung_record_renewal_review(text, integer, text) to service_role;");
    expect(SQL).toContain("revoke all on function public.belehrung_record_renewal_review(text, integer, text) from public, anon, authenticated;");
    expect(SQL).toMatch(/set renewal_interval_reviewed_at = now\(\)/);
  });

  test("the earlier migrations are not edited", () => {
    expect(readFileSync(join(__dirname, "../../../supabase/migrations/20261104090000_belehrungen_employee_portal.sql"), "utf8")).toContain(
      "add column renewal_interval_reviewed_at timestamptz;",
    );
  });
});
