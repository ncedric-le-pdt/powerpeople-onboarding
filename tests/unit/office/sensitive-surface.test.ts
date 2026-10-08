import { describe, expect, test } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// Office now sees the full IBAN and Steuer-ID on the protected applicant
// detail page. This pins WHERE those values may appear in application code, so
// the wider visibility cannot silently spread to lists, invitations, logs,
// client components or exports (the XLSX workbook stays masked).

const ROOT = process.cwd();

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(ROOT, dir))) {
    const path = join(dir, entry);
    const stat = statSync(join(ROOT, path));
    if (stat.isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|tsx)$/.test(entry)) out.push(path);
  }
  return out;
}

const SENSITIVE = /iban|tax_?id|social_?security|steuer-id/i;

describe("where IBAN / Steuer-ID / SSN may appear in Office code", () => {
  test("only the detail DTO, its three sections, the labels, the XLSX masker and the export-error mapping mention them", () => {
    const files = [...sourceFiles("lib/office"), ...sourceFiles("app/office"), ...sourceFiles("components/office")]
      .filter((file) => SENSITIVE.test(readFileSync(join(ROOT, file), "utf8")))
      .sort();
    expect(files).toEqual([
      "components/office/applicant-bank-section.tsx",
      "components/office/applicant-social-insurance-section.tsx",
      "components/office/applicant-tax-section.tsx",
      "lib/office/applicant-detail-labels.ts", // field label + invalid_iban explanation, no values
      "lib/office/applicant-detail-service.ts", // the one DTO
      "lib/office/applicants-list-service.ts", // comment: the list RPC never returns them
      "lib/office/xlsx-export-builder.ts", // masks to the last 4 characters
      "lib/office/zvoove-export-service.ts", // error-code mapping only
    ]);
  });

  test("the XLSX builder masks both values and never writes them in full", () => {
    const source = readFileSync(join(ROOT, "lib/office/xlsx-export-builder.ts"), "utf8");
    expect(source).toContain("maskTrailing4(detail.iban)");
    expect(source).toContain("maskTrailing4(detail.taxId)");
    expect(source).not.toMatch(/key: "(iban|taxId)"/);
  });

  test("no client component receives the Office detail DTO or reads its IBAN / Steuer-ID", () => {
    const clientFiles = [...sourceFiles("components"), ...sourceFiles("app")].filter((file) => {
      const source = readFileSync(join(ROOT, file), "utf8");
      return /^\s*["']use client["']/.test(source);
    });
    expect(clientFiles.length).toBeGreaterThan(10);
    for (const file of clientFiles) {
      const source = readFileSync(join(ROOT, file), "utf8");
      expect(source, relative(ROOT, file)).not.toMatch(/OfficeApplicantDetail\b/);
      expect(source, relative(ROOT, file)).not.toMatch(/detail\.(iban|taxId|socialSecurityNumber)/);
    }
  });

  test("no Office or staff-edit server code logs a sensitive value", () => {
    const files = [...sourceFiles("lib/office"), ...sourceFiles("lib/staff-edit"), ...sourceFiles("app/office")];
    for (const file of files) {
      const source = readFileSync(join(ROOT, file), "utf8");
      for (const call of source.match(/console\.(log|error|warn|info)\([^;]*\);/g) ?? []) {
        expect(call, relative(ROOT, file)).not.toMatch(/iban|taxId|tax_id|socialSecurity|social_security|values|input/i);
      }
    }
  });
});
