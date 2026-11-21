import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

// zvoove_links.resource_type decides where the receipt and document exports START their identity lookup
// (a cached 'employee' makes them try the employee record first, which can send a receipt to the employee file
// route instead of the candidate PE Kontakt when the original candidate record is still readable). Only those
// exports' own claim-fenced reconcile (reconcileExportLink) may change it. The OSH export, which verifies
// identity live and writes only OSH dates, must never write the link.
const OUTBOUND = join(__dirname, "../../../lib/zvoove/outbound");
const OSH_FILES = readdirSync(OUTBOUND).filter((f) => /^osh-.*\.ts$/.test(f) || f === "verified-employee-resolver.ts");
const LINK_WRITERS = [
  /zvoove_update_link_resource/,
  /zvoove_export_reconcile_link_resource/,
  /reconcileExportLink/,
  /from\(\s*["']zvoove_links["']\s*\)\s*\.(update|upsert|insert|delete)/,
  /sync_link/i,
];

describe("the OSH export never writes the zvoove link", () => {
  test("the OSH modules were found", () => {
    expect(OSH_FILES).toEqual(expect.arrayContaining(["osh-export-service.ts", "osh-export-rpc.ts", "osh-manual-service.ts", "verified-employee-resolver.ts"]));
  });

  test.each(OSH_FILES)("%s contains no call that changes zvoove_links", (file) => {
    const source = readFileSync(join(OUTBOUND, file), "utf-8");
    for (const pattern of LINK_WRITERS) expect(source, `${file} matches ${pattern}`).not.toMatch(pattern);
  });

  test("no migration of the OSH export defines a function that updates zvoove_links", () => {
    const dir = join(__dirname, "../../../supabase/migrations");
    for (const f of readdirSync(dir).filter((n) => /belehrung_osh/.test(n))) {
      const sql = readFileSync(join(dir, f), "utf-8");
      expect(sql, f).not.toMatch(/update\s+public\.zvoove_links/i);
    }
  });
});
