import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

// The Lohn workflow restructure must not undo SEC-01-HF (verified Lohn session) or give ordinary Office accounts their
// document resolution rights back (ADM-01), and must not touch a setting, a timer or a deletion path.

const root = process.cwd();
const migration = readFileSync(join(root, "supabase/migrations/20261206090000_lohn_nachreichung_offen_and_archive_rule.sql"), "utf8");
const code = migration.replace(/--.*$/gm, "");
const read = (file: string) => readFileSync(join(root, file), "utf8");

describe("Lohn workflow restructure: release safety", () => {
  test("the migration redefines none of the Office document actions, so ADM-01's Administrator-only rule stays", () => {
    expect(code).not.toMatch(/function public\.office_(set_document_not_required|complete_document_requirement|resolve_information_request)/);
    expect(code).not.toMatch(/internal_office_actor_(in_branch|is_admin)/);
  });

  test("the Lohn actions authorize through the Lohn user's own branch, never through Office helpers or a caller-supplied branch", () => {
    for (const name of ["lohn_resolve_outstanding_requirement", "lohn_close_information_request"]) {
      const body = code.slice(code.indexOf(`function public.${name}`), code.indexOf("revoke all", code.indexOf(`function public.${name}`)));
      expect(body).toContain("internal_lohn_user_branch(p_lohn_user_id)");
      expect(body).not.toMatch(/p_(office_)?branch/);
      expect(body).not.toContain("office_users");
    }
  });

  test("no setting is changed except the one new, additive row, and nothing is deleted", () => {
    expect(code).not.toMatch(/update\s+public\.applicant_lifecycle_settings/i);
    expect(code).not.toMatch(/delete\s+from/i);
    expect(code).not.toMatch(/drop\s+table/i);
    expect(code.match(/insert into public\.applicant_lifecycle_settings/gi)).toHaveLength(1);
    expect(code).toMatch(/'lohn_archive_rule_effective_at'/);
    expect(code).not.toMatch(/retention_deletion_enabled|retention_handoff_enabled|lifecycle_routing_enabled|auto_archive_enabled/);
  });

  test("no new function is executable by anon or authenticated", () => {
    expect(code).not.toMatch(/grant execute[^;]*to\s+(anon|authenticated|public)/i);
    for (const name of ["lohn_list_outstanding_requirements", "lohn_resolve_outstanding_requirement", "lohn_close_information_request"]) {
      expect(code).toMatch(new RegExp(`revoke all on function public\\.${name}\\([^)]*\\) from public, anon, authenticated;`));
    }
  });

  test("SEC-01-HF stays in place: Lohn identity comes from the verified session, the new page and actions go through it", () => {
    expect(read("lib/lohn/session.ts")).toMatch(/export async function resolveLohnUser[\s\S]*verifyLohnSession\(\)/);
    expect(read("components/lohn/lohn-nachreichung-page.tsx")).toContain("await resolveLohnUser()");
    const actions = read("app/lohn/(dashboard)/recent/actions.ts");
    expect(actions.match(/await verifyLohnSession\(\)/g)).toHaveLength(2);
    // the user id handed to the database is the session's, never a parameter of the action
    expect(actions).not.toMatch(/export async function \w+\([^)]*(lohnUserId|userId)/);
  });

  test("no timer, service, nginx or environment file is part of the change", () => {
    expect(code).not.toMatch(/systemd|nginx|cron/i);
  });
});
