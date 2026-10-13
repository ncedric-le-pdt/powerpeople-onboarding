import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

// Structural guards for the recovery rules that must never regress:
// the system itself never concludes a Zvoove file is absent, and nothing
// writes to Zvoove from the recovery code.

const ROOT = join(__dirname, "..", "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

describe("recovery safety invariants", () => {
  test("no source file anywhere decides 'absent' automatically (no confirmed_absent outcome, no 'absent' presence result)", () => {
    for (const dir of ["lib", "components", "app"]) {
      const walk = (path: string): string[] =>
        readdirSync(join(ROOT, path), { withFileTypes: true }).flatMap((entry) =>
          entry.isDirectory() ? walk(join(path, entry.name)) : /\.(ts|tsx)$/.test(entry.name) ? [join(path, entry.name)] : [],
        );
      for (const file of walk(dir)) {
        const source = read(file);
        expect(source, file).not.toMatch(/confirmed_absent/);
        expect(source, file).not.toMatch(/outcome:\s*"absent"/);
      }
    }
  });

  test("the recovery and presence modules never reference a Zvoove write function", () => {
    for (const file of ["lib/zvoove/outbound/document-presence.ts", "lib/zvoove/outbound/document-reconciliation-service.ts"]) {
      const source = read(file);
      expect(source, file).not.toMatch(/zvoovePostMultipart|zvoovePostJson|zvoovePut\b|exportDocumentTo(Candidate|Employee)/);
    }
  });

  test("the migrations contain no 'confirmed_absent' outcome and disable the old resolver", () => {
    const migration = read("supabase/migrations/20261024090000_zvoove_document_export_recovery.sql");
    expect(migration).not.toMatch(/confirmed_absent/);
    expect(migration).toMatch(/revoke all on function public\.zvoove_resolve_document_export_reconciliation\(uuid, uuid, text\) from service_role/);
    expect(migration).toMatch(/is disabled; use zvoove_resolve_document_export_by_evidence/);
  });

  test("the attestation needs the explicit confirmation flag, checked server-side", () => {
    const source = read("lib/office/zvoove-export-service.ts");
    expect(source).toMatch(/confirmedMissing !== true/);
  });
});
