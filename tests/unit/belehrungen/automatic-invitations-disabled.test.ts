import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

// B2 adds MANUAL invitations only. These guards fail if anything outside
// the Office action layer starts claiming/sending Belehrungen invitations
// (a route handler, cron endpoint, job, or the existing export pipeline).
const SENDER_SYMBOLS = ["office_claim_belehrung_invitation", "attemptBelehrungInvitation", "attemptBulkBelehrungInvitations", "sendBelehrungInvitationEmail"];

function filesReferencing(symbol: string): string[] {
  try {
    return execFileSync("git", ["grep", "--untracked", "-l", symbol, "--", "app", "lib", "components", "scripts", "deploy", "proxy.ts"], {
      encoding: "utf8",
    })
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
}

describe("no automatic Belehrungen invitation trigger", () => {
  test("invitation sending is reachable only from the Office server actions and its own service/email modules", () => {
    const allowed = new Set([
      "app/office/(dashboard)/belehrungen/actions.ts",
      "lib/office/belehrung-invitation-service.ts",
      "lib/email/send-belehrung-invitation-email.ts",
      // BEL-P6: the gated reminder/renewal job (off by default, see its own tests).
      "lib/belehrungen/jobs-service.ts",
    ]);
    const offenders = SENDER_SYMBOLS.flatMap(filesReferencing).filter((file) => !allowed.has(file));
    expect(offenders).toEqual([]);
  });

  test("no route handler or deploy unit mentions Belehrungen invitations", () => {
    for (const pattern of ["belehrung_invitation", "Belehrung invitation"]) {
      const hits = filesReferencing(pattern).filter((file) => /route\.ts$|^deploy\//.test(file));
      expect(hits, pattern).toEqual([]);
    }
  });

  test("the migration never enables automatic invitations or writes the settings row", () => {
    const sql = readFileSync("supabase/migrations/20261103090000_belehrungen_manual_invitations.sql", "utf8");
    expect(sql).not.toMatch(/automatic_invitations_enabled\s*=\s*true/i);
    expect(sql).not.toMatch(/update\s+public\.belehrung_settings/i);
    expect(sql).not.toMatch(/insert\s+into\s+public\.belehrung_settings/i);
    expect(sql).not.toMatch(/create\s+trigger[^;]*after\s+insert[^;]*zvoove/i);
  });
});

describe("BEL-P8 migration safety (automatic first invitation)", () => {
  const sql = readFileSync("supabase/migrations/20261119500000_belehrung_automatic_initial.sql", "utf8");
  const code = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");

  test("the migration enables nothing, sets no cutoff and writes no data", () => {
    expect(code).not.toMatch(/automatic_invitations_enabled\s*=\s*true/i);
    expect(code).not.toMatch(/automatic_enabled_at\s*=/i);
    expect(code).not.toMatch(/update\s+public\.belehrung_settings/i);
    // Outside function bodies (between $$ markers) there is no data statement at all.
    const topLevel = code.replace(/\$\$[\s\S]*?\$\$/g, "");
    expect(topLevel).not.toMatch(/^\s*(insert\s+into|update|delete\s+from)\b/im);
  });

  test("the automatic kind has no path around the cutoff: the candidates are limited to exports at or after it", () => {
    expect(code).toMatch(/ex\.first_export_at\s*>=\s*st\.automatic_enabled_at/);
    expect(code).toMatch(/st\.automatic_enabled_at is not null/i);
    expect(code).toMatch(/where st\.automatic_invitations_enabled\s+and c\.reason = 'due'/i);
  });

  test("classification uses every qualifying export (incl. partial_success) while sending needs a real success", () => {
    expect(code).toMatch(/att\.status in \('success', 'already_current', 'partial_success'\)/);
    expect(code).toMatch(/bool_or\(att\.status in \('success', 'already_current'\)\) as has_success/);
    expect(code).toMatch(/when not s\.has_success then 'partial_export_only'/);
  });

  test("no timer or deploy unit is added for it", () => {
    const hits = filesReferencing("belehrung_automatic_initial").filter((file) => /^deploy\//.test(file));
    expect(hits).toEqual([]);
  });
});
