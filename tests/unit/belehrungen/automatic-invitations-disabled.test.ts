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
