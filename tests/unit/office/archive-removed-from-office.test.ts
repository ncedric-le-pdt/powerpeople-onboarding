import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

// Archive management belongs exclusively to Lohn: the Office application contains no archive route, no archive
// server action, no archive write call and no navigation entry for it.

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? files(full) : /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

describe("Office has no archive functionality", () => {
  test("no Office archive route or server-action file exists (/office/archive is a 404)", () => {
    expect(existsSync("app/office/(dashboard)/archive")).toBe(false);
    expect(existsSync("app/office/(dashboard)/archive/page.tsx")).toBe(false);
    expect(existsSync("app/office/(dashboard)/archive/actions.ts")).toBe(false);
  });

  test("nothing under app/office or the Office-only libs calls an archive write/list RPC or imports archive actions", () => {
    const forbidden = [
      /office_(restore_applicant|resolve_retention_review|list_archived_applicants|get_archive_overview)/,
      /archive\/actions/,
      /\b(restoreApplicantAction|resolveRetentionReviewAction)\b/,
      /["'`]\/office\/archive(?![-\w])/,
    ];
    const navigation = files("components/office").filter((f) => /office-(sidebar|shell|header)/.test(f));
    const offenders = [...files("app/office"), ...navigation, ...files("lib/office").filter((f) => /(find-sources|applicant-navigation)/.test(f))]
      .filter((file) => {
        const text = readFileSync(file, "utf8");
        return forbidden.some((pattern) => pattern.test(text));
      });
    expect(offenders).toEqual([]);
  });

  test("the Office archive service exports no write function any more", () => {
    const text = readFileSync("lib/office/archive-service.ts", "utf8");
    expect(text).not.toMatch(/export async function (archiveApplicant|restoreApplicant|resolveRetentionReview|listArchivedApplicants|getArchiveOverview)\b/);
    expect(text).not.toMatch(/office_(restore_applicant|resolve_retention_review)/);
    // the one archive write Office keeps: manual archiving of applicants that have not been exported to Lohn
    expect([...text.matchAll(/rpc\("(office_[a-z_]+)"/g)].map((m) => m[1]).filter((n) => /archive/.test(n))).toEqual(["office_get_archive_states", "office_archive_applicant"]);
  });
});
